import React, { useEffect } from 'react';
import axios from 'axios';
import {
  usePlaidLink,
  PlaidLinkOnSuccessMetadata,
  PlaidLinkOnExitMetadata,
  PlaidLinkError,
  PlaidLinkOptionsWithLinkToken,
  PlaidLinkOnEventMetadata,
  PlaidLinkStableEvent,
} from 'react-plaid-link';
import { useHistory } from 'react-router-dom';
import { toast } from 'react-toastify';

import { logEvent, logSuccess, logExit } from '../util/index.tsx'; // functions to log and save errors and metadata from Link events.
import {
  exchangeToken,
  setItemState,
  refreshAuthByItem,
} from '../services/api.tsx';
import {
  useItems,
  useLink,
  useErrors,
  useAccounts,
} from '../services/index.js';

interface Props {
  isOauth?: boolean;
  token: string;
  userId: number;
  itemId?: number | null;
  children?: React.ReactNode;
  isProcessor: boolean;
  isIdentity: boolean;
}

// Uses the usePlaidLink hook to manage the Plaid Link creation.  See https://github.com/plaid/react-plaid-link for full usage instructions.
// The link token passed to usePlaidLink cannot be null.  It must be generated outside of this component.  In this sample app, the link token
// is generated in the link context in client/src/services/link.js.
const LinkButton: React.FC<Props> = (props: Props) => {
  const history = useHistory();
  const { getItemsByUser, getItemById } = useItems();
  const { getAccountsByUser } = useAccounts();
  const { generateLinkToken } = useLink();
  const { setError, resetError } = useErrors();

  // define onSuccess, onExit and onEvent functions as configs for Plaid Link creation
  const onSuccess = async (
    publicToken: string | null,
    metadata: PlaidLinkOnSuccessMetadata
  ) => {
    // log and save metatdata
    logSuccess(metadata, props.userId);
    if (props.itemId != null) {
      // update mode: no need to exchange public token.
      // Fetch the account and routing numbers (or processor token) again, since some banks issue
      // new ones after update mode and the old ones stop working. The login itself succeeded, so
      // the Item is marked good even if this refresh fails.
      try {
        await refreshAuthByItem(props.itemId);
      } catch (e) {
        console.error('Error refreshing account numbers:', e);
        toast.error("Your account numbers couldn't be refreshed.");
      }
      await setItemState(props.itemId, 'good');
      getItemById(props.itemId, true);
      getAccountsByUser(props.userId);
      resetError();
      history.push(`/user/${props.userId}`);
      // regular link mode: exchange public token for access token
    } else {
      // call to Plaid api endpoint: /item/public_token/exchange in order to obtain access_token which is then stored with the created item
      try {
        await exchangeToken(
          publicToken!,
          metadata.institution,
          metadata.accounts,
          props.userId,
          props.isProcessor,
          props.isIdentity
        );
        getItemsByUser(props.userId, true);
        resetError();
        history.push(`/user/${props.userId}`);
      } catch (e) {
        console.error('Full error object:', e);
        const response = axios.isAxiosError(e) ? e.response : undefined;
        console.error('Error response:', response);
        console.error('Error response data:', response?.data);
        // Extract error message from API response
        const errorMessage =
          response?.data?.message ||
          (e instanceof Error && e.message) ||
          'An error occurred while linking your account';
        const errorCode = response?.data?.error || 'API_ERROR';
        console.log(
          'Setting error with code:',
          errorCode,
          'message:',
          errorMessage
        );
        setError(errorCode, errorMessage);
        // Stay on the same page to show the error, don't navigate away
        return;
      }
    }
  };

  const onExit = async (
    error: PlaidLinkError | null,
    metadata: PlaidLinkOnExitMetadata
  ) => {
    // log and save error and metatdata
    logExit(error, metadata, props.userId);
    if (error != null) {
      if (error.error_code === 'INVALID_LINK_TOKEN') {
        await generateLinkToken(props.userId, props.itemId, props.isIdentity);
      } else {
        setError(
          error.error_code,
          error.display_message || error.error_message
        );
      }
    }
    // to handle other error codes, see https://plaid.com/docs/errors/
  };

  const onEvent = async (
    eventName: PlaidLinkStableEvent | string,
    metadata: PlaidLinkOnEventMetadata
  ) => {
    // handle errors in the event end-user does not exit with onExit function error enabled.
    if (eventName === 'ERROR' && metadata.error_code != null) {
      setError(metadata.error_code, ' ');
    }
    logEvent(eventName, metadata);
  };

  const config: PlaidLinkOptionsWithLinkToken = {
    onSuccess,
    onExit,
    onEvent,
    token: props.token,
  };

  if (props.isOauth) {
    config.receivedRedirectUri = window.location.href; // add additional receivedRedirectUri config when handling an OAuth reidrect
  }

  const { open, ready } = usePlaidLink(config);

  useEffect(() => {
    // initiallizes Link automatically
    if (props.isOauth && ready) {
      open();
    } else if (ready) {
      localStorage.setItem(
        'oauthConfig',
        JSON.stringify({
          userId: props.userId,
          itemId: props.itemId,
          token: props.token,
          isProcessor: props.isProcessor,
          isIdentity: props.isIdentity,
        })
      );
      open();
    }
  }, [
    ready,
    open,
    props.isOauth,
    props.userId,
    props.itemId,
    props.token,
    props.isProcessor,
    props.isIdentity,
  ]);

  return <></>;
};

LinkButton.displayName = 'LinkButton';
export default LinkButton;
