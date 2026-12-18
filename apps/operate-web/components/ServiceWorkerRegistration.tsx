"use client";

import { useEffect } from "react";

import { SERVICE_WORKER_PATH } from "@/lib/pwa/app-manifest";

/**
 * Registers the console's service worker (ADR-0552), which is what lets a browser offer to install
 * the console as an app. Production only: in development a cached worker would outlive the code it
 * was built from. A refused registration is ignored, because the console works exactly the same as
 * a website without it; the only thing lost is the install offer and the offline page.
 */
export function ServiceWorkerRegistration(): null {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register(SERVICE_WORKER_PATH, { scope: "/" }).catch(() => undefined);
  }, []);
  return null;
}
