import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  adapterConfigLeaksSharedSecret,
  authorizationHeaderIsPlaintext,
  authorizationHeaderIsSecretRef,
  authorizationHeaderValue,
  buildCreateDispatcherSecretBody,
  buildHttpAdapterConfigWithSecretRef,
  isPaperclipSecretRef,
} from "../src/paperclip-secret-ref.js";

const SECRET = "eg-test-shared-secret-012345";
const SECRET_ID = "00000000-0000-4000-8000-0000000000aa";

function loadFixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../fixtures/paperclip/${name}`, import.meta.url)),
      "utf8",
    ),
  );
}

describe("Paperclip secret_ref fixtures", () => {
  it("create-secret request stores the full Bearer Authorization value", () => {
    const fixture = loadFixture("create-secret-request.json") as {
      name: string;
      value: string;
    };
    expect(fixture.name).toBe("ebbgate-dispatcher-authorization");
    expect(fixture.value.startsWith("Bearer ")).toBe(true);
    expect(fixture.value).not.toMatch(/eg-test-shared-secret/);
  });

  it("http adapter config fixture uses secret_ref, not a plaintext Authorization string", () => {
    const fixture = loadFixture("http-adapter-config-secret-ref.json") as {
      adapterConfig: unknown;
      _todo: string;
    };
    expect(authorizationHeaderIsSecretRef(fixture.adapterConfig)).toBe(true);
    expect(authorizationHeaderIsPlaintext(fixture.adapterConfig)).toBe(false);
    expect(fixture._todo).toContain("TODO(verify-paperclip)");

    const auth = (
      fixture.adapterConfig as {
        headers: { Authorization: unknown };
      }
    ).headers.Authorization;
    expect(isPaperclipSecretRef(auth)).toBe(true);
    expect(auth).toEqual({
      type: "secret_ref",
      secretId: SECRET_ID,
      version: "latest",
    });
  });

  it("agent GET fixture echoes the secret_ref binding, never a Bearer token", () => {
    const fixture = loadFixture("http-adapter-agent-get-secret-ref.json") as {
      adapterConfig: unknown;
    };
    expect(authorizationHeaderIsSecretRef(fixture.adapterConfig)).toBe(true);
    expect(JSON.stringify(fixture)).not.toMatch(/Bearer [A-Za-z0-9_-]{8,}/);
    expect(adapterConfigLeaksSharedSecret(fixture.adapterConfig, SECRET)).toBe(false);
  });
});

describe("paperclip-secret-ref helpers", () => {
  it("builds a create-secret body whose value is Bearer + shared secret", () => {
    expect(buildCreateDispatcherSecretBody({ sharedSecret: SECRET })).toEqual({
      name: "ebbgate-dispatcher-authorization",
      value: authorizationHeaderValue(SECRET),
    });
  });

  it("builds an http adapterConfig that never embeds the shared secret", () => {
    const config = buildHttpAdapterConfigWithSecretRef({
      url: "http://127.0.0.1:8790/run",
      secretId: SECRET_ID,
    });
    expect(authorizationHeaderIsSecretRef(config)).toBe(true);
    expect(authorizationHeaderIsPlaintext(config)).toBe(false);
    expect(adapterConfigLeaksSharedSecret(config, SECRET)).toBe(false);
    expect(JSON.stringify(config)).not.toContain(SECRET);
    expect(JSON.stringify(config)).not.toContain("Bearer ");
  });

  it("rejects a non-UUID secretId", () => {
    expect(() =>
      buildHttpAdapterConfigWithSecretRef({
        url: "http://127.0.0.1:8790/run",
        secretId: "not-a-uuid",
      }),
    ).toThrow(/UUID/);
  });

  it("detects the plaintext Authorization form that Paperclip would echo", () => {
    const plaintext = {
      url: "http://127.0.0.1:8790/run",
      headers: { Authorization: authorizationHeaderValue(SECRET) },
    };
    expect(authorizationHeaderIsPlaintext(plaintext)).toBe(true);
    expect(authorizationHeaderIsSecretRef(plaintext)).toBe(false);
    expect(adapterConfigLeaksSharedSecret(plaintext, SECRET)).toBe(true);
  });
});
