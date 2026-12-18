const SIGN_IN_ERROR = "Sign-in failed. Check your email and password, then try again.";
const SESSION_ERROR = "Could not restore your session. Please sign in again.";
const SIGN_OUT_ERROR = "Sign-out failed. Please try again.";
const LISTENER_ERROR = "Could not initialize authentication. Please reload the page.";

async function callAuth(operation, errorMessage) {
  try {
    const result = await operation();
    if (result.error) throw new Error();
    return result.data;
  } catch {
    throw new Error(errorMessage);
  }
}

export function createAdminAuth(auth) {
  return {
    async signIn(email, password) {
      const data = await callAuth(
        () => auth.signInWithPassword({ email, password }),
        SIGN_IN_ERROR
      );
      if (!data.session) throw new Error(SIGN_IN_ERROR);
      return data.session;
    },

    async getSession() {
      const data = await callAuth(() => auth.getSession(), SESSION_ERROR);
      return data.session;
    },

    onAuthStateChange(callback) {
      try {
        const { data, error } = auth.onAuthStateChange((_event, session) => {
          callback(session);
        });
        if (error) throw new Error();
        return () => data.subscription.unsubscribe();
      } catch {
        throw new Error(LISTENER_ERROR);
      }
    },

    async signOut() {
      await callAuth(() => auth.signOut(), SIGN_OUT_ERROR);
    },
  };
}
