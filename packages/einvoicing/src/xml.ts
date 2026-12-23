// The XML tree, its parser and its canonical serialiser moved to `@crossengin/xml` (ADR-0576), so
// single sign-on's SAML signature verification uses the same canonicaliser rather than a second one.
// This module keeps every name this package exported, so nothing that imported them changes.
export * from "@crossengin/xml";
