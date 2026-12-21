/**
 * @file Defines the route for link token creation.
 */

const express = require('express');
const { asyncWrapper } = require('../middleware');

const plaid = require('../plaid');
const { retrieveItemById } = require('../db/queries');

const { PLAID_SANDBOX_REDIRECT_URI, PLAID_PRODUCTION_REDIRECT_URI, PLAID_ENV } =
  process.env;

const redirectUri =
  PLAID_ENV === 'sandbox'
    ? PLAID_SANDBOX_REDIRECT_URI
    : PLAID_PRODUCTION_REDIRECT_URI;
const router = express.Router();

router.post(
  '/',
  asyncWrapper(async (req, res) => {
    try {
      const { userId, itemId, isIdentity } = req.body;
      let accessToken = null;
      let products = ['auth', 'signal']; // signal is recommended even if just using balance
      if (itemId != null) {
        // for the link update mode, include access token and an empty products array
        const itemIdResponse = await retrieveItemById(itemId);
        accessToken = itemIdResponse.plaid_access_token;
        products = [];
      }
      let webhookUrl = null;
      try {
        const response = await fetch('http://localhost:4040/api/tunnels');
        const { tunnels } = await response.json();
        const tunnel = tunnels.find(t => t.proto === 'https') || tunnels[0];
        if (tunnel) {
          webhookUrl = `${tunnel.public_url}/services/webhook`;
        }
      } catch (ngrokErr) {
        console.log('ngrok not available, webhook will not be configured');
      }

      const linkTokenParams = {
        user: {
          // This should correspond to a unique id for the current user.
          client_user_id: `uniqueId${userId}`,
        },
        client_name: 'Pattern',
        products,
        country_codes: ['US'],
        language: 'en',
        access_token: accessToken,
      };

      if (webhookUrl) {
        linkTokenParams.webhook = webhookUrl;
      }

      // identity is requested only where supported: putting it in products would block users
      // whose bank doesn't support Identity and disable flows like Database Auth.
      if (isIdentity && itemId == null) {
        linkTokenParams.required_if_supported_products = ['identity'];
      }

      // If user has entered a redirect uri in the .env file
      if (redirectUri.indexOf('http') === 0) {
        linkTokenParams.redirect_uri = redirectUri;
      }
      const createResponse = await plaid.linkTokenCreate(linkTokenParams);
      res.json(createResponse);
    } catch (err) {
      console.log(
        'error while fetching client token',
        err.body || err.message || err
      );

      const keysMissingOrInvalid =
        err.body?.error_code === 'INVALID_API_KEYS' ||
        (err.body?.error_code === 'MISSING_FIELDS' &&
          /client_id|secret/.test(err.body.error_message)) ||
        (err.message && err.message.includes('PLAID_SECRET'));
      const errorMessage = keysMissingOrInvalid
        ? 'Plaid API keys are missing or invalid. Please set PLAID_CLIENT_ID and PLAID_SECRET_SANDBOX in your .env file.'
        : err.message || 'An error occurred while creating link token';

      const errorResponse =
        !keysMissingOrInvalid && err.body
          ? err.body
          : { error: 'Internal Server Error', message: errorMessage };
      res.status(500).json(errorResponse);
    }
  })
);

module.exports = router;
