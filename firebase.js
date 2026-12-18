// firebase.js — Sessions 1 + 3 of SYNC-PLAN.md.
//
// Session 1 decisions (see comments at each):
//   1. authDomain is the SERVING domain, paired with vercel.json's /__/auth/*
//      proxy. If the app ever moves to a custom domain, change BOTH.
//   2. Redirect, not popup — reliable inside the iOS home-screen app.
//
// Session 3 adds Firestore. This is where the ~92 KB gzipped lands, deferred
// until now on purpose. Offline persistence is on, so writes made in airplane
// mode queue locally and land on reconnect.
//
// The config is not secret — Firebase web config is public by design and
// ships in every browser. Security comes entirely from Firestore rules.

import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithRedirect,
  getRedirectResult,
  onAuthStateChanged,
  signOut
} from 'firebase/auth';
import {
  initializeFirestore,
  persistentLocalCache,
  disableNetwork,
  enableNetwork,
  doc,
  writeBatch,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  arrayUnion,
  query,
  where,
  limit,
  onSnapshot,
  collection
} from 'firebase/firestore';

const firebaseConfig = {
  apiKey: 'AIzaSyCe9iy0avKz9rwwi5fuk_gQsFrieEot3so',
  authDomain: 'little-fires.vercel.app',
  projectId: 'little-fires',
  storageBucket: 'little-fires.firebasestorage.app',
  messagingSenderId: '751852393812',
  appId: '1:751852393812:web:e72c9a1bdcbe54276664c1'
};

const app = initializeApp(firebaseConfig);

export const auth = getAuth(app);

// Offline persistence: a write made with no connection is queued in IndexedDB
// and sent on reconnect. This is what makes airplane-mode edits eventually
// land without any code in the app caring.
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache()
});

// The Gmail scope is RESTRICTED by Google: fine for the project owner and
// named test users with no verification, but publishing it to strangers needs
// full OAuth verification plus the annual CASA security assessment.
export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

// Takes an options object so an ordinary sign-in never drags a mail-permission
// screen in front of someone who only wanted their tasks to sync. The scope is
// requested INCREMENTALLY - at the moment the email feature is switched on.
export function startGoogleSignIn(options) {
  const provider = new GoogleAuthProvider();
  if (options && options.gmail) {
    provider.addScope(GMAIL_READONLY_SCOPE);
    // Without this, a user who already has a Google session is signed straight
    // back in with the scopes they granted last time - no consent screen, and
    // no Gmail access, with nothing to indicate why.
    provider.setCustomParameters({ prompt: 'consent' });
  }
  return signInWithRedirect(auth, provider);
}

// The Google OAuth access token - NOT the Firebase ID token, and not on the
// user object. It is the only credential the Gmail REST API accepts, it exists
// solely on the redirect result, and it lasts about an hour with no refresh
// token available to the browser. Hence: scanning is a button, never a
// background job.
export function googleAccessTokenFrom(result) {
  try {
    const cred = GoogleAuthProvider.credentialFromResult(result);
    return (cred && cred.accessToken) || null;
  } catch (err) {
    return null;
  }
}

// Dec 2026: force Firestore to drop its connections and open new ones.
//
// Detaching and re-attaching listeners is NOT enough to revive a dead stream.
// Every listener on this db shares one underlying "watch" connection, and a
// re-attach simply rides the existing one. On a phone that has been
// suspended, that connection can be a zombie: the SDK believes it is open,
// the server stopped sending down it long ago, and no error ever fires. The
// write side is a separate connection opened on demand - which is exactly
// why the phone kept SENDING changes while receiving none.
//
// disableNetwork/enableNetwork is the only public way to make the SDK tear
// the connection down and dial again. Queued writes are kept and sent on
// re-enable; nothing is lost. Serialised, so two triggers arriving together
// (visibility + online) cannot interleave a disable with an enable.
let restartChain = Promise.resolve();
export function restartNetwork() {
  restartChain = restartChain
    .then(() => disableNetwork(db))
    .then(() => enableNetwork(db))
    .catch((err) => {
      console.error('network restart failed:', err);
      // Never leave the network off because the cycle tripped halfway.
      return enableNetwork(db).catch(() => {});
    });
  return restartChain;
}

export function endSignIn() {
  return signOut(auth);
}

export {
  onAuthStateChanged, getRedirectResult, onSnapshot, collection, doc,
  // Session 2 (pairing): direct reads/writes for the invite handshake, which
  // is request/response rather than mirror-shaped, so pushDocs is wrong for it.
  getDoc, setDoc, updateDoc, deleteDoc, arrayUnion, query, where, limit
};

// The one write primitive the mirror uses. Takes [{ path, data }] and commits
// them as batches of up to 450 (Firestore's limit is 500; headroom is cheap).
// setDoc semantics with merge:false — the local record IS the truth in a
// one-way push, so the cloud copy is replaced, not patched.
//
// Serialised through a single in-flight promise so two rapid flushes cannot
// interleave their batches.
//
// 17 Dec 2026: a failure no longer poisons the chain. It used to be
// pushChain.then(...) on its own, and .then on a REJECTED promise never runs
// its callback - so one failed batch (a rules rejection, a quota error)
// silently stopped every later push from this page until it was reloaded,
// while the app carried on as if it were syncing. Each call now starts from
// a chain that has had its failure absorbed, and returns its OWN promise, so
// the caller still sees its own error and keeps the stamps un-advanced.
// 18 Dec 2026: circuit breaker. A sync bug that writes in a loop costs the
// whole free daily quota in hours and leaves every device unable to sync
// until the next day. Normal use is a few writes per edit; even a full
// first sync is a few thousand documents once. Past WRITE_LIMIT documents
// in WRITE_WINDOW_MS, this page stops sending and says so, and stays
// stopped until it is reloaded - a loop that pauses and resumes would still
// drain the quota, just more slowly.
const WRITE_LIMIT = 3000;
const WRITE_WINDOW_MS = 10 * 60 * 1000;
let writeLog = [];        // [timestamp, count]
let writesTripped = false;
function writeBudgetAllows(n) {
  if (writesTripped) return false;
  const now = Date.now();
  writeLog = writeLog.filter(([t]) => now - t < WRITE_WINDOW_MS);
  const used = writeLog.reduce((sum, [, c]) => sum + c, 0);
  if (used + n > WRITE_LIMIT) {
    writesTripped = true;
    console.error('pushDocs: write limit tripped (' + (used + n) + ' docs in 10 min); sending stopped until reload');
    return false;
  }
  writeLog.push([now, n]);
  return true;
}

let pushChain = Promise.resolve();
export function pushDocs(ops, options) {
  if (!ops || !ops.length) return pushChain.catch(() => {});
  // `deliberate` is for the one bulk upload a person asks for by pressing a
  // button; everything automatic goes through the budget.
  if (!(options && options.deliberate) && !writeBudgetAllows(ops.length)) {
    const err = new Error('write limit reached');
    err.code = 'lf/write-limit';
    return Promise.reject(err);
  }
  const run = pushChain.catch(() => {}).then(async () => {
    for (let i = 0; i < ops.length; i += 450) {
      const slice = ops.slice(i, i + 450);
      const batch = writeBatch(db);
      slice.forEach(({ path, data }) => {
        batch.set(doc(db, path), data);
      });
      await batch.commit();
    }
  });
  pushChain = run;
  return run;
}

export function describeAuthError(err) {
  const code = (err && err.code) || '';
  switch (code) {
    case 'auth/network-request-failed':
      return 'No connection. Sign-in needs the network; the rest of the app works offline.';
    case 'auth/unauthorized-domain':
      return 'This domain is not authorized for sign-in. (Firebase Console → Authentication → Settings → Authorized domains.)';
    case 'auth/user-disabled':
      return 'This account has been disabled.';
    case 'auth/operation-not-allowed':
      return 'Google sign-in is not enabled for this project.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a moment and try again.';
    default:
      return 'Sign-in failed' + (code ? ' (' + code + ')' : '') + '. Try again.';
  }
}
