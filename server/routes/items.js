/**
 * @file Defines all routes for the Items route.
 */

const express = require('express');
const axios = require('axios');
const Boom = require('@hapi/boom');
const {
  retrieveItemById,
  retrieveAccountsByItemId,
  createItem,
  deleteItem,
  updateItemStatus,
  createAccount,
  updateBalances,
  updateAuthNumbers,
  updateProcessorToken,
  updateIdentityCheck,
  createTransfer,
} = require('../db/queries');
const { asyncWrapper } = require('../middleware');
const plaid = require('../plaid');
const {
  sanitizeAccounts,
  sanitizeItems,
  isValidItemStatus,
  validItemStatuses,
} = require('../util');

const router = express.Router();

const { DWOLLA_ACCESS_TOKEN } = process.env;
const { DWOLLA_MASTER_ACCOUNT_ID } = process.env;
const DWOLLA_BASE_URL = 'https://api-sandbox.dwolla.com';

const itemNeedsUpdateError = () =>
  Boom.boomify(
    new Error(
      'Your bank connection needs to be updated. Use Update Login before transferring funds.'
    ),
    { statusCode: 409 }
  );

// transfers from an Item that needs update mode may use stale account numbers and fail or be returned
const assertItemIsGood = item => {
  if (item.status !== 'good') {
    throw itemNeedsUpdateError();
  }
};

/**
 * First exchanges a public token for a private token via the Plaid API and
 * stores the newly created item in the DB.  Then fetches auth data or processor token and identity data from
 * the Plaid API and creates and stores newly created account in the DB.
 *
 * @param {string} publicToken public token returned from the onSuccess call back in Link.
 * @param {string} institutionId the Plaid institution ID of the new item.
 * @param {string} userId the Plaid user ID of the active user.
 * @param {object} accounts the accounts chosen by the user from the onSuccess metadata.
 * @param {boolean} isProcessor false if developer is using a Plaid partner (processor)
 * @param {boolean} isIdentity true if in identity mode.
 */

// create Dwolla Customer and obtain customer url
const createDwollaCustomer = async (firstName, lastName) => {
  const response = await axios.post(
    `${DWOLLA_BASE_URL}/customers`,
    {
      firstName,
      lastName,
      email: `${Math.random() // because Dwolla does not allow identical emails, and sandbox data is always the same.
        .toString(36)
        .slice(2)}@sampleApp.com`,
      ipAddress: '99.99.99.99', // dummy data: a unique identifier for Dwolla
    },
    {
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${DWOLLA_ACCESS_TOKEN}`,
        Accept: 'application/vnd.dwolla.v1.hal+json',
      },
    }
  );
  return response.headers.location;
};

// send processor token to Dwolla customer url to create customer Funding source and obtain customer funding source url
const createDwollaCustomerFundingSource = async (
  account,
  customerUrl,
  processorToken
) => {
  const response = await axios.post(
    `${customerUrl}/funding-sources`,
    {
      plaidToken: processorToken,
      name: account.subtype,
    },
    {
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${DWOLLA_ACCESS_TOKEN}`,
        Accept: 'application/vnd.dwolla.v1.hal+json',
      },
    }
  );
  return response.headers.location;
};

// remove a customer funding source from Dwolla, so a new one can be created for the same bank account
const removeDwollaFundingSource = async fundingSourceUrl => {
  await axios.post(
    fundingSourceUrl,
    { removed: true },
    {
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${DWOLLA_ACCESS_TOKEN}`,
        Accept: 'application/vnd.dwolla.v1.hal+json',
      },
    }
  );
};

router.post(
  '/',
  asyncWrapper(async (req, res) => {
    const {
      publicToken,
      institutionId,
      userId,
      accounts,
      isProcessor,
      isIdentity,
    } = req.body;

    // exchange the public token for a private access token and store with the item.
    const response = await plaid.itemPublicTokenExchange({
      public_token: publicToken,
    });
    const accessToken = response.access_token;
    const itemId = response.item_id;
    const newItem = await createItem(
      institutionId,
      accessToken,
      itemId,
      userId
    );

    // in case developer did not customize their Account Select in the dashboard to enable only one account,
    // choose the checking or savings account.
    const checkingAccount = accounts.filter(
      account => account.subtype === 'checking'
    );
    const savingsAccount = accounts.filter(
      account => account.subtype === 'savings'
    );
    let account;
    if (accounts.length === 1) {
      [account] = accounts;
    } else if (checkingAccount.length > 0) {
      [account] = checkingAccount;
    } else {
      [account] = savingsAccount;
    }

    // the request is the same for both auth and identity calls
    const authAndIdRequest = {
      access_token: accessToken,
      options: {
        account_ids: [account.id],
      },
    };
    // identity info will remain null if not identity
    let emails = null;
    let ownerNames = null;
    let firstName = 'firstName';
    let lastName = 'lastName';

    // auth numbers will remain null if not auth
    let authNumbers = {
      account: null,
      routing: null,
      wire_routing: null,
    };

    // balances will be null if not auth or identity, only until the first transfer is
    // evaluated with /signal/evaluate
    let balances = {
      available: null,
      current: null,
      iso_currency_code: null,
      unofficial_currency_code: null,
    };
    if (isIdentity) {
      try {
        const identityResponse = await plaid.identityGet(authAndIdRequest);
        emails = identityResponse.accounts[0].owners[0].emails.map(
          email => email.data
        );

        ownerNames = identityResponse.accounts[0].owners[0].names;
        const fullName = ownerNames[0].split(' ');
        [firstName] = fullName;
        lastName = fullName[fullName.length - 1];

        if (isProcessor) {
          // in this case, authGet will not be called, so we'll need the balance from the identity call.
          balances = identityResponse.accounts[0].balances;
        }
      } catch (err) {
        // identity is in required_if_supported_products, so Items from banks that don't
        // support Identity won't have it; leave identity info null for those.
        if (err.body?.error_code !== 'PRODUCTS_NOT_SUPPORTED') {
          throw err;
        }
      }
    }
    // processorToken is only set if VITE_IS_PROCESSOR is true in .env file
    let processorToken = null;
    let customerUrl = null;
    let fundingSourceUrl = null;

    if (!isProcessor) {
      const authResponse = await plaid.authGet(authAndIdRequest);
      [authNumbers] = authResponse.numbers.ach;
      balances = authResponse.accounts[0].balances;
    } else {
      const processorRequest = {
        access_token: accessToken,
        account_id: account.id,
        processor: 'dwolla',
      };
      const processorTokenResponse =
        await plaid.processorTokenCreate(processorRequest);
      processorToken = processorTokenResponse.processor_token;

      // create Dwolla Customer and obtain customer url
      customerUrl = await createDwollaCustomer(firstName, lastName);

      // send processor token to Dwolla customer url to create customer Funding source and obtain customer funding source url
      fundingSourceUrl = await createDwollaCustomerFundingSource(
        account,
        customerUrl,
        processorToken
      );
    }

    // if not isProcessor, processorToken, customerUrl and fundingSouceUrl will all be null
    const newAccount = await createAccount(
      itemId,
      userId,
      account,
      balances,
      authNumbers,
      ownerNames,
      emails,
      processorToken,
      customerUrl,
      fundingSourceUrl
    );
    // a new account needs its own ownership check
    await updateIdentityCheck(userId, false);

    res.json({
      items: sanitizeItems(newItem),
      accounts: sanitizeAccounts(newAccount),
    });
  })
);

// Make Dwolla transfer from customer funding source to app's master account.  Obtain Dwolla transfer url
// and save to transfers table.
// TODO:  make transfers provider and obtain transfers by item to disply on UI.

router.post(
  '/makeTransfer',
  asyncWrapper(async (req, res) => {
    const { fundingSourceUrl, amount, itemId } = req.body;
    assertItemIsGood(await retrieveItemById(itemId));

    const transferResponse = await axios.post(
      `${DWOLLA_BASE_URL}/transfers`,
      {
        _links: {
          source: {
            href: fundingSourceUrl,
          },
          destination: {
            href: `${DWOLLA_BASE_URL}/funding-sources/${DWOLLA_MASTER_ACCOUNT_ID}`,
          },
        },
        amount: {
          currency: 'USD',
          value: `${amount}`,
        },
      },
      {
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${DWOLLA_ACCESS_TOKEN}`,
          Accept: 'application/vnd.dwolla.v1.hal+json',
        },
      }
    );
    const transUrl = transferResponse.headers.location;

    // get the confirmed amount from the transfer url
    const confirmedTransfer = await axios.get(transUrl, {
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${DWOLLA_ACCESS_TOKEN}`,
        Accept: 'application/vnd.dwolla.v1.hal+json',
      },
    });
    const confirmedAmount = confirmedTransfer.data.amount.value;

    const transfer = await createTransfer(itemId, confirmedAmount, transUrl);
    res.json({ transfer });
  })
);
/**
 * Retrieves a single item.
 *
 * @param {string} itemId the ID of the item.
 * @returns {Object[]} an array containing a single item.
 */
router.get(
  '/:itemId',
  asyncWrapper(async (req, res) => {
    const { itemId } = req.params;
    const item = await retrieveItemById(itemId);
    res.json(sanitizeItems(item));
  })
);

/**
 * Updates a single item.
 *
 * @param {string} itemId the ID of the item.
 * @returns {Object[]} an array containing a single item.
 */
router.put(
  '/:itemId',
  asyncWrapper(async (req, res) => {
    const { itemId } = req.params;
    const { status } = req.body;

    if (status) {
      if (!isValidItemStatus(status)) {
        const error = new Error(
          'Cannot set item status. Please use an accepted value.'
        );
        error.acceptedValues = [validItemStatuses.values()];
        throw Boom.boomify(error, { statusCode: 400 });
      }
      await updateItemStatus(itemId, status);
      const item = await retrieveItemById(itemId);
      res.json(sanitizeItems(item));
    } else {
      const error = new Error('You must provide updated item information.');
      error.acceptedKeys = ['status'];
      throw Boom.boomify(error, { statusCode: 400 });
    }
  })
);

/**
 * Re-fetches the account and routing numbers (or, in processor mode, a new processor token
 * and Dwolla funding source) after the Item goes through update mode. Some banks, such as
 * Chase, issue new tokenized account numbers when consent is renewed after it was revoked
 * or expired, and the old numbers stop working.
 * https://plaid.com/docs/auth/#tan-expiration
 *
 * @param {number} itemId the ID of the item.
 * @returns {Object[]} an array containing the updated account.
 */
router.put(
  '/:itemId/auth',
  asyncWrapper(async (req, res) => {
    const { itemId } = req.params;
    const { plaid_access_token: accessToken } = await retrieveItemById(itemId);
    const [account] = await retrieveAccountsByItemId(itemId);
    let updatedAccount;

    // processor_token is only stored for accounts linked with VITE_IS_PROCESSOR set to true
    if (account.processor_token == null) {
      const authResponse = await plaid.authGet({
        access_token: accessToken,
        options: {
          account_ids: [account.plaid_account_id],
        },
      });
      const [numbers] = authResponse.numbers.ach;
      updatedAccount = await updateAuthNumbers(
        account.plaid_account_id,
        numbers
      );
    } else {
      const processorTokenResponse = await plaid.processorTokenCreate({
        access_token: accessToken,
        account_id: account.plaid_account_id,
        processor: 'dwolla',
      });
      const processorToken = processorTokenResponse.processor_token;

      // create and save the new funding source before removing the old one, so a failure
      // partway through never leaves the account pointing at a removed funding source
      const fundingSourceUrl = await createDwollaCustomerFundingSource(
        account,
        account.cust_url,
        processorToken
      );
      updatedAccount = await updateProcessorToken(
        account.plaid_account_id,
        processorToken,
        fundingSourceUrl
      );
      try {
        await removeDwollaFundingSource(account.funding_source_url);
      } catch (err) {
        console.error(
          `Unable to remove old Dwolla funding source ${account.funding_source_url}:`,
          err.response?.data || err.message
        );
      }
    }

    res.json(sanitizeAccounts(updatedAccount));
  })
);

/**
 * Evaluates transfer risk using Plaid Signal before allowing a transfer
 *
 * @param {number} itemId the ID of the item.
 * @param {string} accountId the account id.
 * @param {number} amount the transfer amount to evaluate.
 * @param {string} userId the user id for tracking.
 * @returns {Object} signal evaluation result with acceptance status.
 */
router.post(
  '/:itemId/signal/evaluate',
  asyncWrapper(async (req, res) => {
    const { itemId } = req.params;
    const { accountId, amount, userId } = req.body;

    if (!amount || amount <= 0) {
      throw Boom.boomify(new Error('Valid transfer amount is required'), {
        statusCode: 400,
      });
    }

    const item = await retrieveItemById(itemId);
    assertItemIsGood(item);
    const { plaid_access_token: accessToken } = item;
    const { RULESET_KEY } = process.env;

    if (!RULESET_KEY) {
      const baseError = new Error(
        'RULESET_KEY is not configured in environment variables. Please add it to your .env file.'
      );
      const error = Boom.boomify(baseError, {
        statusCode: 503, // Service Unavailable
      });
      // Override Boom's default behavior of hiding 5xx error messages
      error.output.payload.message = error.message;
      throw error;
    }

    // Generate a unique client_transaction_id to track this specific proposed transaction
    // Note: Using Math.random() for simplicity in this demo. In production, use a proper
    // UUID library (e.g., uuid.v4()) or your system's transaction ID scheme.
    const randomString = Math.random().toString(36).substring(2, 15);
    const clientTransactionId = `user_${userId}_${Date.now()}_${randomString}`;

    const signalRequest = {
      access_token: accessToken,
      account_id: accountId,
      client_transaction_id: clientTransactionId, // Unique ID to track this proposed transaction
      amount: parseFloat(amount),
      client_user_id: userId.toString(),
      ruleset_key: RULESET_KEY,
    };

    let signalResponse;
    let isLoginRequired;
    try {
      signalResponse = await plaid.signalEvaluate(signalRequest);
      // the evaluation can still succeed, using older data, with a warning instead of an error
      isLoginRequired = (signalResponse.warnings || []).some(
        warning => warning.warning_code === 'ITEM_LOGIN_REQUIRED'
      );
    } catch (err) {
      if (err.body?.error_code !== 'ITEM_LOGIN_REQUIRED') {
        throw err;
      }
      isLoginRequired = true;
    }
    // this call is the app's only regular check of the Item, so handle a login error the same
    // way as an ITEM_LOGIN_REQUIRED webhook
    if (isLoginRequired) {
      await updateItemStatus(item.id, 'bad');
      req.io.emit('ERROR', {
        itemId: item.id,
        errorCode: 'ITEM_LOGIN_REQUIRED',
      });
      throw itemNeedsUpdateError();
    }

    const { ruleset } = signalResponse;
    const outcome = ruleset?.result;
    const isAccepted = outcome?.toUpperCase() === 'ACCEPT';
    const coreAttributes = signalResponse.core_attributes || {};

    // /signal/evaluate already returns real-time balances, so store those instead of
    // paying for a separate /accounts/balance/get call
    let account = null;
    if (
      coreAttributes.available_balance != null ||
      coreAttributes.current_balance != null
    ) {
      [account] = await updateBalances(
        accountId,
        coreAttributes.current_balance,
        coreAttributes.available_balance
      );
    }

    // Return the complete signal evaluation result
    res.json({
      is_accepted: isAccepted,
      outcome,
      ruleset_key: ruleset?.ruleset_key,
      client_transaction_id: clientTransactionId,
      core_attributes: coreAttributes,
      ruleset,
      scores: signalResponse.scores,
      warnings: signalResponse.warnings,
      account: account && sanitizeAccounts(account)[0],
    });
  })
);

/**
 * Deletes a single item and related accounts and transactions.
 * Also removes the item from the Plaid API
 * access_token associated with the Item is no longer valid
 * https://plaid.com/docs/api/items/#itemremove
 * @param {string} itemId the ID of the item.
 * @returns status of 204 if successful
 */
router.delete(
  '/:itemId',
  asyncWrapper(async (req, res) => {
    const { itemId } = req.params;
    const { plaid_access_token: accessToken } = await retrieveItemById(itemId);
    try {
      await plaid.itemRemove({
        access_token: accessToken,
      });
    } catch (error) {
      throw Boom.boomify(
        new Error('Item could not be removed in the Plaid API.'),
        { statusCode: 500 }
      );
    }
    await deleteItem(itemId);

    res.sendStatus(204);
  })
);

/**
 * Retrieves all accounts associated with a single item.
 *
 * @param {string} itemId the ID of the item.
 * @returns {Object[]} an array of accounts.
 */
router.get(
  '/:itemId/accounts',
  asyncWrapper(async (req, res) => {
    const { itemId } = req.params;
    const accounts = await retrieveAccountsByItemId(itemId);
    res.json(sanitizeAccounts(accounts));
  })
);

/**
 * -- This endpoint will only work in the sandbox enviornment --
 * Forces an Item into an ITEM_LOGIN_REQUIRED (bad) error state.
 * An ITEM_LOGIN_REQUIRED webhook will be fired after a call to this endpoint.
 * https://plaid.com/docs/api/sandbox/#sandboxitemreset_login
 *
 * @param {string} itemId the Plaid ID of the item.
 * @return {Object} the response from the Plaid API.
 */
router.post(
  '/sandbox/item/reset_login',
  asyncWrapper(async (req, res) => {
    try {
      const { itemId } = req.body;
      const { plaid_access_token: accessToken } =
        await retrieveItemById(itemId);
      const resetResponse = await plaid.sandboxItemResetLogin({
        access_token: accessToken,
      });
      // Update item status immediately (webhook may not arrive if ngrok expired)
      await updateItemStatus(itemId, 'bad');
      res.json(resetResponse);
    } catch (error) {
      if (error.statusCode === 400) {
        console.log(
          'Each item is registered with the ngrok URL that was active when it was created. If that URL has changed (for example, you switched ngrok accounts), no webhook will be received from the call to sandboxItemResetLogin for previously created items; create a new item to test. For more information, see the troubleshooting guide in the readme file.'
        );
      }
      throw error;
    }
  })
);

module.exports = router;
