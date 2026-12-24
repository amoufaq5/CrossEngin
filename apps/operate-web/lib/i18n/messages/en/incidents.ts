export const incidents = {
  "incidents.changeCouldNotRecordedSo":
    "The change could not be recorded, so it was refused rather than made unaudited. This is retryable.",
  "incidents.credentialNamesNoPersonEvery":
    "This credential names no person, and every incident change is attributed to one. Sign in as a user.",
  "incidents.externalCommunicationAlreadyAttestedInci":
    "External communication is already attested for this incident; record a later update as a 'comms sent' note.",
  "incidents.publishPostmortemTwoReviewersNeither":
    "{detail}. Publish the postmortem (two reviewers, neither its author) before closing.",
  "incidents.somebodyChangedIncidentSinceYou":
    "Somebody changed this incident since you loaded it. Reload, check what changed, and try again.",
  "incidents.youWrotePostmortemSoYou":
    "You wrote this postmortem, so you cannot review it; two other people must.",
} as const;
