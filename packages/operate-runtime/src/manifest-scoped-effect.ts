import type { Manifest } from "@crossengin/kernel/manifest";

import type { WriteEffect } from "./write-effects.js";

const SCOPE = Symbol.for("crossengin.manifest-scoped-effect");

type ScopedEffect = WriteEffect & { readonly [SCOPE]: (manifest: Manifest) => WriteEffect | null };

/**
 * A deployment's additional write effect that applies only to the manifests it is meant for
 * (ADR-0543). `additionalWriteEffects` is handed to every gateway this process compiles — the boot
 * manifest's and every tenant's own — while an effect like track-and-trace reporting reads entities
 * only some manifests declare, and the typed store refuses to plan an entity its manifest lacks. So
 * the effect is built per manifest: `compileOperateServer` calls `build` with the manifest it is
 * compiling and serves what it answers, or nothing for `null`.
 *
 * Called directly, without that resolution, the effect throws, because a scoped effect running
 * against a manifest nobody asked about is the condition it exists to prevent.
 */
export function manifestScopedEffect(
  build: (manifest: Manifest) => WriteEffect | null,
): WriteEffect {
  const unresolved = (async () => {
    throw new Error(
      "a manifest-scoped write effect ran without being resolved against its manifest",
    );
  }) as unknown as ScopedEffect;
  Object.defineProperty(unresolved, SCOPE, { value: build });
  return unresolved;
}

function isScoped(effect: WriteEffect): effect is ScopedEffect {
  return typeof (effect as Partial<ScopedEffect>)[SCOPE] === "function";
}

/** The effects to serve for `manifest`: every plain effect, and each scoped one this manifest wants. */
export function resolveManifestScopedEffects(
  effects: readonly WriteEffect[],
  manifest: Manifest,
): WriteEffect[] {
  return effects.flatMap((e) => {
    if (!isScoped(e)) return [e];
    const built = e[SCOPE](manifest);
    return built === null ? [] : [built];
  });
}
