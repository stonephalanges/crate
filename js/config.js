// ─────────────────────────────────────────────────────────────
//  Crate — configuration
//  The only line you must change is CLIENT_ID (see SETUP.md).
// ─────────────────────────────────────────────────────────────
export const CONFIG = {
  // OAuth 2.0 Client ID from Google Cloud Console (Web application type)
  CLIENT_ID: '494780493104-22n8eik3o0tgffpdhbbejkpfa27bgb0p.apps.googleusercontent.com',

  // Name of the Drive folder that holds your music. Crate looks for it at the
  // top level of My Drive first, then anywhere. You can also pick a different
  // folder later in Settings by pasting its link.
  ROOT_FOLDER_NAME: 'Music',

  APP_NAME: 'crate-burner',

  // Read-only access to your files, plus a private app folder that only Crate
  // can see (used to sync playlists, favorites and play counts across devices).
  SCOPES: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.appdata',

  // How many files the background tag reader works on at once.
  SCAN_CONCURRENCY: 6,
};
