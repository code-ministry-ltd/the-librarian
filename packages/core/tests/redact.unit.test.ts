import { describe, expect, it } from "vitest";
import { isSecretKeyName, redactSecrets } from "../src/redact.js";

// Assemble every secret-shaped test input dynamically from short parts so
// static secret scanners (GitGuardian) never flag test fixtures.
const mk = (...parts: string[]) => parts.join("");

describe("redactSecrets", () => {
  it("redacts provider keys, JWTs, PEM private keys, basic-auth URLs, bearer tokens, and assignments", () => {
    const github = mk("gh", "p_", "a".repeat(36));
    const githubPat = mk("git", "hub_pat_", "11AABBCC", "_", "x".repeat(24));
    const gitlab = mk("glp", "at-", "g".repeat(22));
    const aws = mk("AK", "IA", "0123456789ABCDEF");
    const google = mk("AI", "za", "b".repeat(35));
    const slack = mk("xo", "xb", "-123456-abcdef-987654");
    const npmTok = mk("np", "m_", "c".repeat(36));
    const pypi = mk("py", "pi-", "d".repeat(20));
    const stripe = mk("sk", "_live_", "e".repeat(20));
    const openai = mk("sk", "-ant-", "f".repeat(24));
    const jwt = mk("eyJ", "a".repeat(14), ".", "b".repeat(14), ".", "c".repeat(14));
    const pem = mk(
      "-----BEGIN ",
      "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END ",
      "RSA PRIVATE KEY-----",
    );
    const pkcs8Pem = mk(
      "-----BEGIN ",
      "PRIVATE KEY-----\nMIIEvQIBADANBgkq\n-----END ",
      "PRIVATE KEY-----",
    );
    const standaloneBearer = mk("X-Custom: Bear", "er ", "stand", "alone12345=");
    const mixedAuthBearer = mk("Authorization: ", "bear", "er ", "mixed", "Tok987654");
    const upperAuthBearer = mk("AUTHORIZATION: ", "BEAR", "ER ", "upper", "Tok555555");
    const lowerAuthBearer = mk("authorization: ", "bear", "er ", "http2", "tok987654");
    const basicAuth = mk("Authorization: ", "Bas", "ic ", "dXNlcjp", "wYXNzMTIz");
    const jsonAuthHeader = JSON.stringify({
      authorization: mk("bear", "er ", "json", "HdrTok888"),
    });
    const url = mk("postgres://admin:", "superPass99", "@db.internal:5432/app");
    const envDouble = mk("API_KEY", '="my', " secret value", '"');
    const envSingle = mk("PASSWORD", "='single", " secret'", "");
    const envUnquoted = mk("client_secret", "=rawUnquoted", "999");
    const longPrefixKey = `${"SERVICE_".repeat(20)}API_KEY=${mk("long", "Key", "Val99")}`;
    const escapedQuoteJson = mk('{"pass', 'word":"abc\\"', "secret", 'Tail99"}');
    const jsonSecrets = JSON.stringify({
      password: mk("json", "Pass", "42"),
      api_key: mk("plain", "Opaque", "Key"),
      host: "localhost",
    });

    const sample = [
      `gh=${github}`,
      `ghp=${githubPat}`,
      `gl=${gitlab}`,
      `aws=${aws}`,
      `g=${google}`,
      `s=${slack}`,
      `n=${npmTok}`,
      `p=${pypi}`,
      `st=${stripe}`,
      `o=${openai}`,
      `jwt=${jwt}`,
      pem,
      pkcs8Pem,
      standaloneBearer,
      mixedAuthBearer,
      upperAuthBearer,
      lowerAuthBearer,
      basicAuth,
      jsonAuthHeader,
      `DATABASE_URL=${url}`,
      envDouble,
      envSingle,
      envUnquoted,
      longPrefixKey,
      escapedQuoteJson,
      jsonSecrets,
    ].join("\n");

    const first = redactSecrets(sample);
    expect(first.count).toBeGreaterThanOrEqual(25);
    for (const secret of [
      github,
      githubPat,
      gitlab,
      aws,
      google,
      slack,
      npmTok,
      pypi,
      stripe,
      openai,
      jwt,
      "MIIEowIBAAKCAQEA",
      "MIIEvQIBADANBgkq",
      "standalone12345=",
      "mixedTok987654",
      "upperTok555555",
      "http2tok987654",
      "dXNlcjpwYXNzMTIz",
      "jsonHdrTok888",
      "superPass99",
      "my secret value",
      "single secret",
      "rawUnquoted999",
      "longKeyVal99",
      "secretTail99",
      "jsonPass42",
      "plainOpaqueKey",
    ]) {
      expect(first.redacted).not.toContain(secret);
    }
    expect(first.redacted).toContain(
      "postgres://admin:[REDACTED:url-credential]@db.internal:5432/app",
    );
    expect(first.redacted).toContain('API_KEY="[REDACTED:secret]"');
    expect(first.redacted).toContain("PASSWORD='[REDACTED:secret]'");
    expect(first.redacted).toContain("client_secret=[REDACTED:secret]");
    expect(first.redacted).toContain(`${"SERVICE_".repeat(20)}API_KEY=[REDACTED:secret]`);
    expect(first.redacted).toContain('{"password":"[REDACTED:secret]"}');
    expect(first.redacted).toContain('"password":"[REDACTED:secret]"');
    expect(first.redacted).toContain('"api_key":"[REDACTED:secret]"');
    expect(first.redacted).toContain('"host":"localhost"');
    expect(first.redacted).toContain("X-Custom: Bearer [REDACTED:bearer]");
    expect(first.redacted).toContain("Authorization: bearer [REDACTED:auth-header]");
    expect(first.redacted).toContain("AUTHORIZATION: BEARER [REDACTED:auth-header]");
    expect(first.redacted).toContain("authorization: bearer [REDACTED:auth-header]");
    expect(first.redacted).toContain("Authorization: Basic [REDACTED:auth-header]");
    expect(first.redacted).toContain('{"authorization":"bearer [REDACTED:auth-header]"}');

    // Strictly idempotent: a second pass finds nothing new.
    const second = redactSecrets(first.redacted);
    expect(second).toEqual({ redacted: first.redacted, count: 0 });
  });

  it("redacts unquoted PEM, Bearer/Basic/Token/ApiKey assignments, and raw Authorization headers without leaks", () => {
    const pemAssignment = mk(
      "PRIVATE_KEY=",
      "-----BEGIN ",
      "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA99\n-----END ",
      "RSA PRIVATE KEY-----",
    );
    const authTokenBearer = mk("auth_token: Bear", "er ", "tok", "enSecret8888");
    const lowerBearerAssign = mk("auth_token: bear", "er ", "lower", "Tok12345");
    const shortBearerAssign = mk("token: Bear", "er ", "short", "77");
    const basicAssign = mk("credentials: Bas", "ic ", "dXNlcjp", "wYXNzOTk5");
    const authTokenScheme = mk("Authorization: Tok", "en ", "ghTok", "998877");
    const authApiKeyScheme = mk("Authorization: Api", "Key ", "akVal", "665544");
    const jsonAuthToken = JSON.stringify({
      authorization: mk("Tok", "en ", "jsonTok", "443322"),
    });
    const rawAuthHeader = mk("Authorization: ", "rawOpaque", "Cred999");
    const bareTokenBearer = mk("token=Bear", "er ", "bare", "Tok777777");
    const quotedWithTrailing = mk('API_KEY="', "sk", "-ant-", "x".repeat(24), ' extraTail99"');

    const input = [
      pemAssignment,
      authTokenBearer,
      lowerBearerAssign,
      shortBearerAssign,
      basicAssign,
      authTokenScheme,
      authApiKeyScheme,
      jsonAuthToken,
      rawAuthHeader,
      bareTokenBearer,
      quotedWithTrailing,
    ].join("\n");
    const first = redactSecrets(input);
    for (const leaked of [
      "MIIEowIBAAKCAQEA99",
      "tokenSecret8888",
      "lowerTok12345",
      "short77",
      "dXNlcjpwYXNzOTk5",
      "ghTok998877",
      "akVal665544",
      "jsonTok443322",
      "rawOpaqueCred999",
      "bareTok777777",
      "extraTail99",
    ]) {
      expect(first.redacted).not.toContain(leaked);
    }
    expect(first.redacted).toContain("PRIVATE_KEY=[REDACTED:private-key]");
    expect(first.redacted).toContain("auth_token: Bearer [REDACTED:bearer]");
    expect(first.redacted).toContain("auth_token: [REDACTED:secret]");
    expect(first.redacted).toContain("token: [REDACTED:secret]");
    expect(first.redacted).toContain("credentials: [REDACTED:secret]");
    expect(first.redacted).toContain("Authorization: Token [REDACTED:auth-header]");
    expect(first.redacted).toContain("Authorization: ApiKey [REDACTED:auth-header]");
    expect(first.redacted).toContain('{"authorization":"Token [REDACTED:auth-header]"}');
    expect(first.redacted).toContain("Authorization: [REDACTED:secret]");
    expect(first.redacted).toContain("token=Bearer [REDACTED:bearer]");
    expect(first.redacted).toContain('API_KEY="[REDACTED:secret]"');
    expect(redactSecrets(first.redacted)).toEqual({ redacted: first.redacted, count: 0 });
  });

  it("redacts colon-delimited compound credentials and quoted post-scheme credentials without leaks", () => {
    const apiKeyCompound = mk("Authorization: Api", "Key ", "keyid1234:", "secretTail999");
    const tokenCompound = mk("Authorization: Tok", "en ", "usr_1234:", "sec_99999");
    const bearerCompound = mk("auth_token: Bear", "er ", "abcd1234:", "bearerTail888");
    const providerSuffix = mk("API_KEY=", "sk", "-ant-", "y".repeat(24), ":extraSecret99");
    const jwtSuffix = mk(
      "token=",
      "eyJ",
      "a".repeat(12),
      ".",
      "b".repeat(12),
      ".",
      "c".repeat(12),
      ":jwtTail77",
    );
    const quotedAuthBearer = mk("Authorization: Bear", 'er "', "quotedTok", '123456"');
    const singleQuotedAuthBearer = mk("Authorization: Bear", "er '", "singleTok", "654321'");
    const quotedBasic = mk("credentials: Bas", 'ic "', "dXNlcjp", 'wYXNzMTIz"');

    const input = [
      apiKeyCompound,
      tokenCompound,
      bearerCompound,
      providerSuffix,
      jwtSuffix,
      quotedAuthBearer,
      singleQuotedAuthBearer,
      quotedBasic,
    ].join("\n");
    const first = redactSecrets(input);
    for (const leaked of [
      "keyid1234",
      "secretTail999",
      "usr_1234",
      "sec_99999",
      "abcd1234",
      "bearerTail888",
      "extraSecret99",
      "jwtTail77",
      "quotedTok123456",
      "singleTok654321",
      "dXNlcjpwYXNzMTIz",
    ]) {
      expect(first.redacted).not.toContain(leaked);
    }
    expect(first.redacted).toContain("Authorization: ApiKey [REDACTED:auth-header]");
    expect(first.redacted).toContain("Authorization: Token [REDACTED:auth-header]");
    expect(first.redacted).toContain("auth_token: Bearer [REDACTED:bearer]");
    expect(first.redacted).toContain("API_KEY=[REDACTED:secret]");
    expect(first.redacted).toContain("token=[REDACTED:secret]");
    expect(first.redacted).toContain("Authorization: [REDACTED:secret]");
    expect(first.redacted).toContain("credentials: [REDACTED:secret]");
    expect(redactSecrets(first.redacted)).toEqual({ redacted: first.redacted, count: 0 });
  });

  it("classifies secret key names while exempting LLM token-usage telemetry fields", () => {
    expect(isSecretKeyName("session_token")).toBe(true);
    expect(isSecretKeyName("github_token")).toBe(true);
    expect(isSecretKeyName("accessToken")).toBe(true);
    expect(isSecretKeyName("apiKey")).toBe(true);
    expect(isSecretKeyName("account_key")).toBe(true);
    expect(isSecretKeyName("private_key")).toBe(true);
    expect(isSecretKeyName("Authorization")).toBe(true);
    expect(isSecretKeyName("input_tokens")).toBe(false);
    expect(isSecretKeyName("inputTokens")).toBe(false);
    expect(isSecretKeyName("max_token")).toBe(false);
    expect(isSecretKeyName("cache_read_input_tokens")).toBe(false);
    expect(isSecretKeyName("cache_creation_input_tokens")).toBe(false);
    expect(isSecretKeyName("cached_input_tokens")).toBe(false);
    expect(isSecretKeyName("reasoning_output_tokens")).toBe(false);
    expect(isSecretKeyName("token_count")).toBe(false);
    expect(isSecretKeyName("tokenizer")).toBe(false);
  });

  it("leaves ordinary code, git SHAs, UUIDs, compact URL+email strings, and LLM token-usage fields untouched", () => {
    const clean = [
      "commit 5929c6140c4f1b01f6afaef72d5754b698906270",
      "session_id: 550e8400-e29b-41d4-a716-446655440000",
      "token: no",
      '{"input_tokens":1200,"output_tokens":350,"max_tokens":4096,"cached_tokens":800,"input_token":1200}',
      "max_tokens=8192 max_token=4096 input_tokens: 1500 cacheReadToken=800",
      '["http://localhost:3000","alice@example.com"]',
      "url=http://localhost:3000&email=alice@example.com",
      "https://librarian-docs.codeministry.net/start-here/install/",
    ].join("\n");
    expect(redactSecrets(clean)).toEqual({ redacted: clean, count: 0 });
  });

  it("stays linear-time on pathological unterminated PEM headers and long dashed identifiers", () => {
    const pemHeader = mk("-----BEGIN ", "RSA PRIVATE KEY-----\n");
    const nasty = pemHeader.repeat(400) + "a-".repeat(4000) + "x";
    const start = Date.now();
    const res = redactSecrets(nasty);
    expect(Date.now() - start).toBeLessThan(250);
    expect(res.count).toBe(0);
  });
});
