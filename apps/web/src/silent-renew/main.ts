import { broadcastResponseToMainFrame } from '@azure/msal-browser/redirect-bridge';

// MSAL v5 reads a silent (iframe) response only through its redirect bridge:
// this page posts the URL's auth response to the app's window and returns.
void broadcastResponseToMainFrame();
