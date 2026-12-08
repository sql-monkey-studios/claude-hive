import { describe, expect, it } from "vitest";
import { scrub } from "../src/server/scrub.js";

const R = "[redacted]";

describe("scrub: redacts", () => {
  it.each([
    ["SSN with dashes", "my ssn is 123-45-6789 ok", `my ssn is ${R} ok`],
    ["SSN with dashes, no keyword", "use 078-05-1120 for it", `use ${R} for it`],
    ["bare SSN near 'ssn'", "SSN: 123456789", `SSN: ${R}`],
    ["bare SSN near 'social security number'", "social security number is 123456789.", `social security number is ${R}.`],
    ["spaced SSN near 'social'", "Social 123 45 6789", `Social ${R}`],
    ["EIN", "Our EIN is 12-3456789.", `Our EIN is ${R}.`],
    ["EIN in parens", "(EIN 98-7654321)", `(EIN ${R})`],
    ["Visa, bare", "card 4111111111111111 exp", `card ${R} exp`],
    ["Visa, spaced", "4111 1111 1111 1111", R],
    ["Mastercard, dashed", "5555-5555-5555-4444!", `${R}!`],
    ["Amex 15 digits", "amex 3782 822463 10005", `amex ${R}`],
    ["Discover", "6011111111111117", R],
    ["19-digit card", "6011000990139424132 is mine", `${R} is mine`],
    ["account number", "account number: 12345678901", `account number: ${R}`],
    ["acct #", "acct #00123456", `acct #${R}`],
    ["routing", "Routing 021000021, account 9876543210", `Routing ${R}, account ${R}`],
    ["ABA", "ABA: 011000015", `ABA: ${R}`],
    ["17-digit account", "Account 12345678901234567", `Account ${R}`],
    ["two numbers in one text", "ssn 123-45-6789 and ein 12-3456789", `ssn ${R} and ein ${R}`],
    ["GitHub token", "push with ghp_abcdefghijklmnopqrstuvwxyz0123456789 now", `push with ${R} now`],
    ["GitHub fine-grained token", "github_pat_11ABCDEFG0_abcdefghijklmnopqrstuvwxyz", R],
    ["Anthropic key", "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz", `key ${R}`],
    ["AWS access key id", "AKIAABCDEFGHIJKLMNOP is the id", `${R} is the id`],
    ["Slack token", "xoxb-1234567890-abcdefghij", R],
    ["GITHUB_TOKEN assignment keeps its name", "GITHUB_TOKEN=abcdef123456", `GITHUB_TOKEN=${R}`],
    ["password in a sentence", "the password: correct-horse-battery", `the password: ${R}`],
    ["JSON-quoted secret", `{"api_key": "abcd1234efgh5678"}`, `{"api_key": "${R}"}`],
    ["Authorization header keeps its scheme", "Authorization: Bearer abc.def.ghi-jkl", `Authorization: Bearer ${R}`],
    ["private key block", "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----", R],
  ])("%s", (_name, input, want) => {
    expect(scrub(input)).toEqual({ text: want, redacted: true });
  });
});

describe("scrub: passes through", () => {
  it.each([
    ["ISO date", "shipped 2026-11-20"],
    ["US date", "due 11/20/2026"],
    ["time", "at 12:30:45 and 9:05"],
    ["timestamp", "2026-11-20T12:30:45Z"],
    ["issue numbers", "fixed #423 and #12345678"],
    ["PR url", "https://github.com/o/r/pull/123456789"],
    ["percentages", "weekly 45% and 5h 100%, 12.5%"],
    ["money", "$1234567890123 is a lot"],
    ["phone", "call 555-123-4567"],
    ["version", "v1.234567890123.4"],
    ["13-digit epoch ms", "at 1732060800000"],
    ["non-Luhn 16 digits", "order 4111111111111112"],
    ["9 digits without keyword", "build 123456789 passed"],
    ["8 digits without keyword", "run 12345678"],
    ["account with a short number", "account 4 has 3 tickets"],
    ["last four only", "account ending 1234"],
    ["ssn word, short number", "ssn rule 12"],
    ["git sha", "commit 4111111111111111abc"],
    ["decimals", "pi 3.14159265358979"],
    ["plain text", "Hello hive, what's next?"],
    ["the word token in prose", "the token budget is fine, tokens: 3"],
    ["a short value after token", "token: 8"],
    ["a branch named for a token", "push feat/token-budget-fix"],
    ["a PEM header without a key", "see the -----BEGIN CERTIFICATE----- section"],
  ])("%s", (_name, input) => {
    expect(scrub(input)).toEqual({ text: input, redacted: false });
  });
});
