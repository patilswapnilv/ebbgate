/**
 * Helpers that publish the `proxy.*` events. Publishing must never throw into
 * the request path, so every emit swallows (and logs, without payloads) a
 * validation/subscriber error and lets the request continue.
 */

import type {
  ProxyRequestBlockedData,
  ProxyRequestCompletedData,
  ProxyRequestStartedData,
  ProxyStateChangedData,
} from "@ebbgate/core";
import type { EventBus } from "../services/events.js";

export interface EmitLogger {
  warn(obj: { err: string }, msg: string): void;
}

function safePublish(
  events: EventBus | undefined,
  logger: EmitLogger | undefined,
  publish: () => void,
): void {
  if (!events) return;
  try {
    publish();
  } catch (err) {
    logger?.warn({ err: String(err) }, "proxy event emit failed");
  }
}

export function emitProxyRequestStarted(
  events: EventBus | undefined,
  data: ProxyRequestStartedData,
  logger?: EmitLogger,
): void {
  safePublish(events, logger, () => events?.publish({ type: "proxy.request.started", data }));
}

export function emitProxyRequestCompleted(
  events: EventBus | undefined,
  data: ProxyRequestCompletedData,
  logger?: EmitLogger,
): void {
  safePublish(events, logger, () => events?.publish({ type: "proxy.request.completed", data }));
}

export function emitProxyRequestBlocked(
  events: EventBus | undefined,
  data: ProxyRequestBlockedData,
  logger?: EmitLogger,
): void {
  safePublish(events, logger, () => events?.publish({ type: "proxy.request.blocked", data }));
}

export function emitProxyStateChanged(
  events: EventBus | undefined,
  data: ProxyStateChangedData,
  logger?: EmitLogger,
): void {
  safePublish(events, logger, () => events?.publish({ type: "proxy.state.changed", data }));
}
