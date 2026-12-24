export const requestFailure = {
  "requestFailure.apiAnsweredButBodyPage":
    "the API answered, but with a body this page could not read ({v0}). Reload the page; if it persists, the console and the API may be different versions.",
  "requestFailure.deploymentDoesNotServe": "this deployment does not serve it.",
  "requestFailure.operateServerRunning": "{v0}. Is operate-server running?",
  "requestFailure.yourRoleDoesNotGrant": "your role does not grant this ({v0}).",
} as const;
