// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { useRef, useSyncExternalStore } from "react";
import type { AppState } from "@bivy/core";
import { controller } from "./controller.js";

/** Shallow equality for derived selector results (objects, arrays, primitives). */
export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
  }
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]!;
    if (!Object.prototype.hasOwnProperty.call(recB, k) || !Object.is(recA[k], recB[k])) return false;
  }
  return true;
}

/**
 * Subscribe a component to a specific slice of the SessionStore.
 * Caches the previous selected result and only triggers a re-render when
 * `isEqual(prev, next)` is false, preventing streaming transcript updates from
 * re-rendering unrelated UI surfaces.
 */
export function useAppSelector<T>(
  selector: (state: AppState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cache = useRef<{ has: boolean; state: AppState | null; value: T }>({
    has: false,
    state: null,
    value: undefined as T,
  });
  const getSnapshot = () => {
    const state = controller.store.getState();
    if (cache.current.has && cache.current.state === state) return cache.current.value;
    const next = selector(state);
    if (cache.current.has && isEqual(cache.current.value, next)) {
      cache.current.state = state;
      return cache.current.value;
    }
    cache.current = { has: true, state, value: next };
    return next;
  };
  return useSyncExternalStore(controller.store.subscribe, getSnapshot);
}

/**
 * Subscribe a component to the full shared SessionStore. Prefer `useAppSelector`
 * for components that only read a slice of state.
 */
export function useAppState(): AppState {
  return useSyncExternalStore(controller.store.subscribe, controller.store.getState);
}

export { controller };
