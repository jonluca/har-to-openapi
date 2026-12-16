import type { Entry, Har } from "har-format";
import { describe, expect, test } from "vitest";
import { generateSpec, generateSpecsWithReport } from "../src/index.js";

const entry = (url: string, status: number = 200): Entry =>
  ({
    request: { url, method: "GET", headers: [], queryString: [], cookies: [] },
    response: {
      status,
      headers: [],
      cookies: [],
      content: { mimeType: "application/json", text: '{"ok":true}', size: 11 },
    },
  }) as unknown as Entry;
const capture = (...entries: Entry[]): Har => ({ log: { entries } }) as Har;

describe("capture routing regressions", () => {
  test.each(["g", "y"])("evaluates a %s URL filter independently for every entry", async (flags) => {
    const urlFilter = new RegExp("https://api\\.test/items", flags);
    urlFilter.lastIndex = 5;
    const { report } = await generateSpecsWithReport(
      capture(...Array.from({ length: 3 }, () => entry("https://api.test/items"))),
      { urlFilter },
    );

    expect(report).toMatchObject({ processedEntries: 3, filteredEntries: 0, operations: 1 });
    expect(urlFilter.lastIndex).toBe(5);
  });

  test("preserves trailing slashes and empty segments when parameterizing paths", async () => {
    const paths = ["/items/123", "/items/123/", "/items//123", "/items//"];
    const { spec } = await generateSpec(capture(...paths.map((path) => entry(`https://api.test${path}`))), {
      attemptToParameterizeUrl: true,
      minLengthForNumericPath: 0,
      validate: true,
    });

    expect(Object.keys(spec.paths).sort()).toEqual(["/items/{id}", "/items/{id}/", "/items//{id}", "/items//"].sort());
    expect(spec.paths["/items//"].parameters).toBeUndefined();
  });

  test("does not infer response bodies under invalid HTTP status keys", async () => {
    const statuses = [-1, 99, 600, 200.5, "200" as unknown as number, 200];
    const { specs, report } = await generateSpecsWithReport(
      capture(...statuses.map((status) => entry("https://api.test/items", status))),
    );

    expect(Object.keys(specs[0].spec.paths["/items"].get.responses)).toEqual(["200"]);
    expect(report.diagnostics.filter((diagnostic) => diagnostic.code === "response-missing")).toHaveLength(5);
  });

  test("retains all observed servers for a merged operation", async () => {
    const { spec } = await generateSpec(
      capture(
        entry("https://api.test:8443/items"),
        entry("http://api.test:8080/items"),
        entry("https://other.test/items"),
        entry("https://api.test:8443/items"),
        entry("https://unrelated.test/other"),
      ),
      { forceAllRequestsInSameSpec: true, addServersToPaths: true, validate: true },
    );

    expect(spec.paths["/items"].get.servers).toEqual([
      { url: "https://api.test:8443" },
      { url: "http://api.test:8080" },
      { url: "https://other.test" },
    ]);
    expect(spec.paths["/other"].get.servers).toEqual([{ url: "https://unrelated.test" }]);
  });

  test("uses the original path spelling when identifiers widen to strings", async () => {
    const { spec } = await generateSpec(
      capture(entry("https://api.test/items/00123/111"), entry("https://api.test/items/+234/222")),
      { attemptToParameterizeUrl: true, strict: true },
    );
    expect(spec.paths["/items/{id}/{id1}"].parameters).toMatchObject([
      { name: "id", example: "+234", schema: { type: "string", default: "+234" } },
      { name: "id1", example: 222, schema: { type: "integer", default: 222 } },
    ]);
  });

  test("normalizes MIME filter values the same way as captured content types", async () => {
    const json = entry("https://api.test/items");
    json.response.content.mimeType = "application/json; charset=UTF-8";
    const html = entry("https://api.test/docs");
    html.response.content.mimeType = "text/html";
    const { specs, report } = await generateSpecsWithReport(capture(json, html), {
      mimeTypes: [" Application/JSON; charset=UTF-8 "],
      strict: true,
    });
    expect(report).toMatchObject({ processedEntries: 1, filteredEntries: 1 });
    expect(Object.keys(specs[0].spec.paths)).toEqual(["/items"]);
  });

  test("merges header names without regard to case and uses the last captured request value", async () => {
    const first = entry("https://api.test/items?X-Trace=abc");
    const second = entry("https://api.test/items");
    first.request.headers = [{ name: "X-Trace", value: "first" }];
    second.request.headers = [{ name: "x-trace", value: "last" }];
    first.response.headers = [{ name: "X-RateLimit", value: "2" }];
    second.response.headers = [{ name: "x-ratelimit", value: "1" }];
    const { spec } = await generateSpec(capture(first, second), {
      strict: true,
      requiredness: "observed",
      includeInferenceEvidence: true,
    });
    const operation = spec.paths["/items"].get;
    expect(operation.parameters).toMatchObject([
      { name: "X-Trace", in: "query", required: false, example: "abc" },
      {
        name: "X-Trace",
        in: "header",
        required: true,
        schema: { default: "last", example: "last" },
        "x-har-observations": { sampleCount: 2, present: 2 },
      },
    ]);
    expect(Object.keys(operation.responses[200].headers)).toEqual(["X-RateLimit"]);
    expect(operation.responses[200].description).toBe("Success");
  });

  test("retains response headers independently of missing or filtered bodies", async () => {
    const samples = [101, 204, 205, 304, 400].map((status) => {
      const sample = entry("https://api.test/items", status);
      sample.response.headers = [{ name: "X-Trace", value: "trace" }];
      if (status !== 400) {
        Reflect.deleteProperty(sample.response, "content");
      }
      return sample;
    });
    const { spec } = await generateSpec(capture(...samples), { strict: true, ignoreBodiesForStatusCodes: [400] });
    for (const {
      response: { status },
    } of samples) {
      const response = spec.paths["/items"].get.responses[status];
      expect(response.headers["X-Trace"].schema).toEqual({ type: "string" });
      expect(Object.keys(response.content ?? {})).toEqual([]);
    }
    expect(spec.paths["/items"].get.responses[400].description).toBe("Bad request");
  });

  test("reports a missing response body while keeping its headers and other captured samples", async () => {
    const partial = entry("https://api.test/items");
    Reflect.deleteProperty(partial.response, "content");
    partial.response.headers = [{ name: "X-Trace", value: "trace" }];
    const { specs, report } = await generateSpecsWithReport(capture(partial, entry("https://api.test/items")));
    expect(report.diagnostics).toMatchObject([{ code: "body-missing", source: { entryIndex: 0 } }]);
    expect(specs[0].spec.paths["/items"].get.responses[200]).toMatchObject({
      headers: { "X-Trace": { schema: { type: "string" } } },
      content: { "application/json": { example: { ok: true } } },
    });
  });

  test("keeps distinct authentication alternatives across captures of one operation", async () => {
    const samples = ["Basic test", "Bearer test", "Basic other"].map((value, index) => {
      const sample = entry("https://api.test/items");
      sample.request.headers = [
        { name: "Authorization", value },
        { name: index ? "x-api-key" : "X-Api-Key", value: "key" },
      ];
      return sample;
    });
    const { spec } = await generateSpec(capture(...samples), { strict: true, examples: "none" });
    expect(spec.paths["/items"].get.security).toEqual([
      { basicAuth: [], "X-Api-Key": [] },
      { bearerAuth: [], "X-Api-Key": [] },
    ]);
    expect(Object.keys(spec.components!.securitySchemes!).sort()).toEqual(["X-Api-Key", "basicAuth", "bearerAuth"]);
  });

  test("uses structured authentication cookies when the Cookie header was omitted", async () => {
    const sample = entry("https://api.test/items");
    sample.request.cookies = [{ name: "session_id", value: "private-cookie" }];
    const { spec, yamlSpec } = await generateSpec(capture(sample), { strict: true });
    expect(spec.paths["/items"].get.security).toEqual([{ cookieSessionId: [] }]);
    expect(yamlSpec).not.toContain("private-cookie");
    const disabled = await generateSpec(capture(sample), { guessAuthenticationHeaders: false });
    expect(disabled.spec.paths["/items"].get.security).toBeUndefined();
  });
});
