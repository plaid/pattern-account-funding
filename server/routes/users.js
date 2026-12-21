/**
 * @file Defines all routes for the Users route.
 */

const express = require('express');
const Boom = require('@hapi/boom');
const {
  retrieveUsers,
  retrieveUserByUsername,
  retrieveAccountsByUserId,
  createUser,
  deleteUsers,
  retrieveItemsByUser,
  retrieveItemById,
  updateIdentityCheck,
  retrieveUserById,
  updateUserInfo,
  createAppFund,
} = require('../db/queries');
const { asyncWrapper } = require('../middleware');
const { sanitizeAccounts, sanitizeItems, sanitizeUsers } = require('../util');

const router = express.Router();

const plaid = require('../plaid');

/**
 * Retrieves all users.
 *
 * @returns {Object[]} an array of users.
 */
router.get(
  '/',
  asyncWrapper(async (req, res) => {
    const users = await retrieveUsers();
    res.json(sanitizeUsers(users));
  })
);

/**
 * Creates a new user (unless the username is already taken).
 *
 * @TODO make this return an array for consistency.
 *
 * @param {string} username the username of the new user.
 * @returns {Object[]} an array containing the new user.
 */
router.post(
  '/',
  asyncWrapper(async (req, res) => {
    const { username, fullname, email, shouldVerifyIdentity } = req.body;
    const usernameExists = await retrieveUserByUsername(username);
    // prevent duplicates
    if (usernameExists)
      throw Boom.boomify(new Error('Username already exists'), {
        statusCode: 409,
      });
    const newUser = await createUser(
      username,
      fullname,
      email,
      shouldVerifyIdentity
    );
    await createAppFund(newUser.id);
    res.json(sanitizeUsers(newUser));
  })
);

/**
 * Retrieves user information for a single user.
 *
 * @param {string} userId the ID of the user.
 * @returns {Object[]} an array containing a single user.
 */
router.get(
  '/:userId',
  asyncWrapper(async (req, res) => {
    const { userId } = req.params;
    const user = await retrieveUserById(userId);
    res.json(sanitizeUsers(user));
  })
);

/**
 * Retrieves all items associated with a single user.
 *
 * @param {string} userId the ID of the user.
 * @returns {Object[]} an array of items.
 */
router.get(
  '/:userId/items',
  asyncWrapper(async (req, res) => {
    const { userId } = req.params;
    const items = await retrieveItemsByUser(userId);
    res.json(sanitizeItems(items));
  })
);

/**
 * Retrieves all accounts associated with a single user.
 *
 * @param {string} userId the ID of the user.
 * @returns {Object[]} an array of accounts.
 */
router.get(
  '/:userId/accounts',
  asyncWrapper(async (req, res) => {
    const { userId } = req.params;
    const accounts = await retrieveAccountsByUserId(userId);
    res.json(sanitizeAccounts(accounts));
  })
);

// Plaid's recommended minimum match score for each field.
// https://plaid.com/docs/identity/interpreting-identity-match/
const MATCH_SCORE_THRESHOLD = 70;

/**
 * Checks that the user owns their linked account by sending the user's name and email
 * to /identity/match, then saves the result as the user's identity check.
 *
 * @param {string} userId the ID of the user.
 * @returns {Object} the match scores and whether the identity check passed.
 */
router.post(
  '/:userId/identity_match',
  asyncWrapper(async (req, res) => {
    const { userId } = req.params;
    const user = await retrieveUserById(userId);
    const [account] = await retrieveAccountsByUserId(userId);
    if (account == null) {
      throw Boom.boomify(new Error('User has no linked account'), {
        statusCode: 400,
      });
    }

    // identity_check is reset whenever the user's name, email or linked account changes, so a
    // passing result still applies and there's no need to pay for another /identity/match call
    if (user.identity_check) {
      res.json({
        identity_available: true,
        identity_check: true,
        name_match: true,
        email_match: true,
        name_score: null,
        email_score: null,
      });
      return;
    }

    const { plaid_access_token: accessToken } = await retrieveItemById(
      account.item_id
    );

    let matchResponse;
    try {
      matchResponse = await plaid.identityMatch({
        access_token: accessToken,
        user: {
          legal_name: user.fullname,
          email_address: user.email,
        },
        options: {
          account_ids: [account.plaid_account_id],
        },
      });
    } catch (err) {
      // identity is in required_if_supported_products, so some Items (e.g. from banks that
      // don't support Identity) can't be checked. Ownership stays unverified for those.
      if (err.body?.error_code !== 'PRODUCTS_NOT_SUPPORTED') {
        throw err;
      }
      await updateIdentityCheck(userId, false);
      res.json({ identity_available: false, identity_check: false });
      return;
    }
    const { legal_name: legalName, email_address: emailAddress } =
      matchResponse.accounts[0];
    const nameScore = legalName?.score ?? null;
    const emailScore = emailAddress?.score ?? null;
    const nameMatch = nameScore != null && nameScore >= MATCH_SCORE_THRESHOLD;
    const emailMatch =
      emailScore != null && emailScore >= MATCH_SCORE_THRESHOLD;
    const identityCheck = nameMatch && emailMatch;

    await updateIdentityCheck(userId, identityCheck);
    res.json({
      identity_available: true,
      identity_check: identityCheck,
      name_match: nameMatch,
      email_match: emailMatch,
      name_score: nameScore,
      email_score: emailScore,
    });
  })
);

/**
 * Updates user info from identity confirmation.
 *
 * @param {string} userId the ID of the user.
 * @returns {Object[]} an array of accounts.
 */
router.put(
  '/:userId/confirmation',
  asyncWrapper(async (req, res) => {
    const { userId } = req.params;
    const { fullname, email } = req.body;
    await updateUserInfo(userId, fullname, email);
    const user = await retrieveUserById(userId);
    res.json(sanitizeUsers(user));
  })
);

/**
 * Deletes a user and its related items
 *
 * @param {string} userId the ID of the user.
 */
router.delete(
  '/:userId',
  asyncWrapper(async (req, res) => {
    const { userId } = req.params;

    // removes all items from Plaid services associated with the user. Once removed, the access_token
    // associated with an Item is no longer valid and cannot be used to
    // access any data that was associated with the Item.

    // @TODO wrap promise in a try catch block once proper error handling introduced
    const items = await retrieveItemsByUser(userId);
    await Promise.all(
      items.map(({ plaid_access_token: token }) =>
        plaid.itemRemove({ access_token: token })
      )
    );

    // delete from the db
    await deleteUsers(userId);
    res.sendStatus(204);
  })
);

module.exports = router;
