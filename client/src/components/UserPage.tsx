import React, { useEffect, useState, useCallback } from 'react';
import axios from 'axios';
import { Link, RouteComponentProps } from 'react-router-dom';
import type { Plaid } from 'plaid';
import { toast } from 'react-toastify';

import {
  RouteInfo,
  ItemType,
  AccountType,
  AppFundType,
  UserType,
} from './types.ts';
import {
  useItems,
  useAccounts,
  useUsers,
  useInstitutions,
} from '../services/index.js';
import {
  matchIdentityByUser,
  getBalanceByItem,
  getAppFundsByUser,
} from '../services/api.tsx';
import Banner from './Banner.tsx';
import { Callout } from './ui/Callout.tsx';
import Item from './Item.tsx';
import ErrorMessage from './ErrorMessage.tsx';
import ConfirmIdentityForm from './ConfirmIdentityForm.tsx';
import IdentityVerificationResults from './IdentityVerificationResults.tsx';
import PatternAccount from './PatternAccount.tsx';
import Transfers from './Transfers.tsx';

const UserPage = ({ match }: RouteComponentProps<RouteInfo>) => {
  const [user, setUser] = useState<UserType>({
    id: 0,
    username: null,
    fullname: null,
    email: null,
    identity_check: false,
    should_verify_identity: true,
    created_at: '',
    updated_at: '',
  });
  const [appFund, setAppFund] = useState<AppFundType | null>(null);
  const [item, setItem] = useState<ItemType | null>(null);
  const [numOfItems, setNumOfItems] = useState(0);
  const [account, setAccount] = useState<AccountType | null>(null);
  const [institution, setInstitution] = useState<Plaid.Institution | null>(
    null
  );
  const [isIdentityChecked, setIsIdentityChecked] = useState(
    user.identity_check
  );
  const [nameMatch, setNameMatch] = useState(false);
  const [emailMatch, setEmailMatch] = useState(false);
  const [nameScore, setNameScore] = useState<number | null>(null);
  const [emailScore, setEmailScore] = useState<number | null>(null);
  const [identityAvailable, setIdentityAvailable] = useState(true);
  const [identityHasBeenChecked, setIdentityHasBeenChecked] = useState(false);
  const [showRetryForm, setShowRetryForm] = useState(false);
  const [showTransfer, setShowTransfer] = useState(false);
  const { getAccountsByUser, accountsByUser } = useAccounts();
  const { usersById, getUserById } = useUsers();
  const { itemsByUser, getItemsByUser } = useItems();
  const { institutionsById, getInstitutionById } = useInstitutions();
  const userId = Number(match.params.userId);

  const getAppFund = useCallback(async (userId: number) => {
    const { data: appFunds } = await getAppFundsByUser(userId);
    setAppFund(appFunds);
  }, []);

  const getBalance = useCallback(async () => {
    if (account != null && item != null) {
      try {
        const { data: newAccount } = await getBalanceByItem(
          item.id,
          account.plaid_account_id
        );
        setAccount(newAccount || {});
      } catch (error) {
        const response = axios.isAxiosError(error) ? error.response : undefined;
        const errorMessage =
          response?.data?.error_message ||
          response?.data?.message ||
          'Unable to retrieve account balance. Please try updating your login credentials.';
        toast.error(errorMessage);
        console.error('Error fetching balance:', error);
      }
    }
  }, [account, item]);

  const userTransfer = async () => {
    if (account == null || item == null) {
      toast.error(
        'No account available for transfer. Please link a bank account first.'
      );
      return;
    }
    if (item.status !== 'good') {
      toast.error(
        'Your bank connection needs to be updated. Use Update Login before transferring funds.'
      );
      return;
    }
    await getBalance();
    setShowTransfer(true);
  };

  // update data store with user
  useEffect(() => {
    getUserById(userId, false);
  }, [getUserById, userId]);

  // set state user and isIdentityChecked from data store
  useEffect(() => {
    setUser(usersById[userId] || {});
    if (usersById[userId] != null) {
      if (usersById[userId].should_verify_identity) {
        setIsIdentityChecked(usersById[userId].identity_check);
      } else {
        setIsIdentityChecked(true);
      }
    }
  }, [usersById, userId]);

  // update data store with the user's item
  useEffect(() => {
    if (userId != null) {
      getItemsByUser(userId, true);
    }
  }, [getItemsByUser, userId]);

  // update state item from data store
  useEffect(() => {
    const newItems: Array<ItemType> = itemsByUser[userId] || [];
    setItem(newItems[0]);
  }, [itemsByUser, userId]);

  // update state number of items from data store
  useEffect(() => {
    if (itemsByUser[userId] != null) {
      setNumOfItems(itemsByUser[userId].length);
    } else {
      setNumOfItems(0);
    }
  }, [itemsByUser, userId]);

  // update data store with the user's account
  useEffect(() => {
    getAccountsByUser(userId);
  }, [getAccountsByUser, userId, numOfItems]);

  // update state account from data store
  useEffect(() => {
    if (accountsByUser[userId] != null && accountsByUser[userId].length > 0) {
      setAccount(accountsByUser[userId][0]);
    }
  }, [accountsByUser, userId, numOfItems]);

  // update data store with institutions
  useEffect(() => {
    if (item != null) {
      getInstitutionById(item.plaid_institution_id);
    }
  }, [getInstitutionById, item]);

  // update state institution from data store
  useEffect(() => {
    if (item != null) {
      setInstitution(institutionsById[item.plaid_institution_id] || {});
    }
  }, [institutionsById, item]);

  // update state with the user's app fund
  useEffect(() => {
    getAppFund(userId);
  }, [userId, getAppFund]);

  // primitive values so the check below re-runs only when the account or the user's
  // name or email changes, since each /identity/match call is billed
  const accountId = account?.id;
  const {
    should_verify_identity: shouldVerifyIdentity,
    fullname,
    email,
  } = user;
  const isUserLoaded = user.id === userId;
  // /identity/match fails while the Item needs update mode, so wait until it's fixed
  const isItemGood = item?.status === 'good';

  useEffect(() => {
    // asks the server to check the user's name and email against the bank's records with /identity/match
    if (
      accountId == null ||
      !isUserLoaded ||
      !shouldVerifyIdentity ||
      !isItemGood
    ) {
      return;
    }
    const checkIdentity = async () => {
      try {
        const { data } = await matchIdentityByUser(userId);
        setIdentityAvailable(data.identity_available);
        setNameMatch(data.name_match);
        setEmailMatch(data.email_match);
        setNameScore(data.name_score);
        setEmailScore(data.email_score);
        setIdentityHasBeenChecked(true);
        setIsIdentityChecked(data.identity_check);
      } catch (error) {
        toast.error('Unable to verify account ownership.');
        console.error('Error matching identity:', error);
      }
    };
    checkIdentity();
  }, [
    accountId,
    isUserLoaded,
    shouldVerifyIdentity,
    isItemGood,
    fullname,
    email,
    userId,
  ]);

  const accountName = account != null ? `${account.name}` : '';

  document.getElementsByTagName('body')[0].style.overflow = 'auto'; // to override overflow:hidden from link pane

  return (
    <div>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: '0.5rem',
        }}
      >
        <Link
          to="/"
          className="text-sm text-black-700 uppercase tracking-wider hover:text-black-1000 no-underline"
        >
          LOGOUT
        </Link>
        <a
          href="https://docs.google.com/forms/d/e/1FAIpQLSfF4Xev5w9RPGr7fNkSHjmtE_dj0ELuHRbDexQ7Tg2xoo6tQg/viewform"
          target="_blank"
          rel="noopener noreferrer"
          style={{
            fontSize: '1rem',
            color: '#0055ff',
            textDecoration: 'underline',
          }}
        >
          Give Feedback
        </a>
      </div>

      <Banner username={user.username} />
      {appFund != null && !showTransfer && isIdentityChecked && (
        <PatternAccount
          userTransfer={userTransfer}
          user={user}
          appFund={appFund}
          numOfItems={numOfItems}
        />
      )}
      {isIdentityChecked && (
        <>
          {showTransfer && account != null && institution != null && (
            <Transfers
              institutionName={institution.name}
              userId={userId}
              setAppFund={setAppFund}
              setShowTransfer={setShowTransfer}
              account={account}
              setAccount={setAccount}
            />
          )}
        </>
      )}
      <Item
        user={user}
        userId={userId}
        removeButton={false}
        linkButton={numOfItems === 0}
        numOfItems={numOfItems}
        accountName={accountName}
        item={item}
        isIdentityChecked={isIdentityChecked}
        account={account}
      />
      <ErrorMessage />
      {numOfItems > 0 &&
        identityHasBeenChecked &&
        user.should_verify_identity &&
        !identityAvailable && (
          <Callout warning>
            This bank did not provide identity data, so account ownership could
            not be verified. Transfer capabilities blocked.
          </Callout>
        )}
      {numOfItems > 0 &&
        identityHasBeenChecked &&
        user.should_verify_identity &&
        identityAvailable && (
          <>
            <IdentityVerificationResults
              userFullname={user.fullname}
              userEmail={user.email}
              bankOwnerNames={account?.owner_names || []}
              bankEmails={account?.emails || []}
              nameMatch={nameMatch}
              emailMatch={emailMatch}
              nameScore={nameScore}
              emailScore={emailScore}
              overallPass={isIdentityChecked}
              onRetry={() => setShowRetryForm(true)}
              showRetryForm={showRetryForm}
            />
            {!isIdentityChecked && showRetryForm && (
              <ConfirmIdentityForm userId={userId} setUser={setUser} />
            )}
          </>
        )}
    </div>
  );
};

UserPage.displayName = 'UserPage';
export default UserPage;
