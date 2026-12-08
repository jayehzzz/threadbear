import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ConvexProvider, ConvexReactClient } from 'convex/react';
import { ConvexError } from 'convex/values';
import { App } from './App';
import { api } from '../../convex/_generated/api';
import { startSignIn, takeSignInFromHash } from './token';
import { LinkConfirm } from './link-confirm';
import { ReplaceSignIn } from './replace-sign-in';
import { applyTheme } from './theme';
import './styles.css';

// A sign-in link (the Mac's Open signed in, or `npm run web:sign-in`)
// carries a one-use code in the fragment, which never reaches a server. Take
// it and wipe it from the address bar before anything renders, then trade it
// for this browser's token (token.ts says why it's never the token itself).
const signIn = takeSignInFromHash();
applyTheme();

const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL as string);
// A browser that's already signed in asks before swapping (token.ts, startSignIn).
if (signIn.code) {
  startSignIn((code) => convex.mutation(api.tokens.claim, { code }), signIn.code, (e) => e instanceof ConvexError, {
    next: signIn.next,
    onSignedIn: (next) => location.replace(next),
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConvexProvider client={convex}>
      <App />
      <LinkConfirm />
      <ReplaceSignIn />
    </ConvexProvider>
  </StrictMode>,
);
