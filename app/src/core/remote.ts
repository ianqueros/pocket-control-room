import { ApiError } from "./api";

type Snapshot<T> = { value: T; at: number };
type Rejection = 401 | 403 | 404 | 409;

export type Remote<T> =
  | { phase: "checking" | "unavailable"; snapshot: Snapshot<T> | null }
  | { phase: "available"; snapshot: Snapshot<T> }
  | { phase: "rejected"; status: Rejection; snapshot: null };

export type Refresh<T> =
  | { type: "started" }
  | { type: "received"; value: T; at: number }
  | { type: "lost" }
  | { type: "rejected"; status: Rejection };

export function initialRemote<T>(): Remote<T> {
  return { phase: "checking", snapshot: null };
}

export function refreshRemote<T>(previous: Remote<T>, refresh: Refresh<T>): Remote<T> {
  switch (refresh.type) {
    case "started":
      if (previous.phase === "unavailable") return previous;
      return { phase: "checking", snapshot: previous.snapshot };
    case "received":
      return { phase: "available", snapshot: { value: refresh.value, at: refresh.at } };
    case "lost":
      return { phase: "unavailable", snapshot: previous.snapshot };
    case "rejected":
      return { phase: "rejected", status: refresh.status, snapshot: null };
  }
}

export function refreshFailure(error: unknown): Refresh<never> {
  if (error instanceof ApiError) {
    const { status } = error;
    if (status === 401 || status === 403 || status === 404 || status === 409) {
      return { type: "rejected", status };
    }
  }
  return { type: "lost" };
}
