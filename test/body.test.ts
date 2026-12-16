import { describe, expect, test } from "vitest";
import { generateSpec } from "../src/index.js";
import {
  formDataHar,
  htmlHar,
  invalidJson,
  multipartMergeHar,
  sameEndpointDiffPayloads,
  securityHar,
} from "./test-utils.js";
import { getBody } from "../src/helpers.js";

const invalidHar = invalidJson();
const har = sameEndpointDiffPayloads();
const securityHeader = securityHar();
const html = htmlHar();
const multipartMerge = multipartMergeHar();

describe("Body and header tests", async () => {
  test(`Doesn't crash on invalid json`, async ({ expect }) => {
    const data = await generateSpec(invalidHar, { filterStandardHeaders: true });
    expect(data).toBeDefined();
  });
  test("Parses normal html properly", async ({ expect }) => {
    const data = await generateSpec(html, { filterStandardHeaders: true });
    expect(data).toBeDefined();
  });
  test(`Merges bodies to same endpoint`, async ({ expect }) => {
    const data = await generateSpec(har, { filterStandardHeaders: true });
    const post = data.spec.paths["/api/users/queries/getCurrentUser"].post;
    const params = post.requestBody.content["application/json"].schema.properties.params;
    const response = post.responses["200"].content["application/json"].schema.properties.result.properties.test;
    expect(params).toBeDefined();
    expect(response).toBeDefined();
    expect(params.anyOf).toBeDefined();
    expect(response).toEqual({
      format: "boolean",
      type: "string",
    });
  });
  test(`Security headers parse properly`, async ({ expect }) => {
    const data = await generateSpec(securityHeader, { securityHeaders: ["X-Auth-Token"] });
    const security = data.spec.paths["/login"].post.security;
    expect(security).toBeDefined();
    expect(security).toHaveLength(1);
    expect(security).toEqual([
      {
        "X-Auth-Token": [],
      },
    ]);
  });
  test(`Not found security headers dont set security property`, async ({ expect }) => {
    const data = await generateSpec(securityHeader, {
      securityHeaders: ["X-Auth-Token-NoExist"],
      guessAuthenticationHeaders: false,
    });
    const security = data.spec.paths["/login"].post.security;
    expect(security).not.toBeDefined();
  });

  test(`Form data with text only is still parsed`, async ({ expect }) => {
    const formHar = formDataHar();
    const data = await generateSpec(formHar);
    const security = data.spec.paths["/loginTwo"].get;
    const requestContent = security.requestBody.content["application/x-www-form-urlencoded"];
    expect(requestContent).toBeDefined();
    expect(requestContent).toEqual({
      schema: {
        properties: {
          foo0: {
            type: "string",
          },
          foo1: {
            type: "string",
          },
        },
        required: ["foo0", "foo1"],
        type: "object",
      },
    });
  });
  test(`Response body getter with no data doesnt crash`, async ({ expect }) => {
    const data = await getBody(undefined, { urlPath: "/", method: "GET", examples: [] }, {} as any);
    expect(data).not.toBeDefined();
  });
  test(`Parses base64 postData`, async ({ expect }) => {
    const buffer = Buffer.from(`{"test":"true"}`);
    const data = await getBody(
      {
        encoding: "base64",
        text: buffer.toString("base64"),
        size: buffer.buffer.byteLength,
        mimeType: "application/json",
      },
      { urlPath: "/", method: "GET", examples: [] },
      {} as any,
    );
    expect(data?.content).toBeDefined();
  });

  test(`Merges multipart form samples and infers required and scalar field types`, async ({ expect }) => {
    const data = await generateSpec(multipartMerge);
    const requestContent = data.spec.paths["/upload"].post.requestBody.content["multipart/form-data"];
    expect(requestContent).toBeDefined();
    expect(requestContent.schema).toEqual({
      type: "object",
      properties: {
        count: {
          type: "integer",
        },
        file: {
          format: "binary",
          type: "string",
        },
        publish: {
          type: "boolean",
        },
        title: {
          type: "string",
        },
      },
      required: ["title", "file"],
    });
  });

  test.each(["mimeType", "header"])("parses multipart text with the boundary from %s", async (source) => {
    const input = multipartMergeHar();
    const [entry] = input.log.entries;
    input.log.entries = [entry];
    const type = "multipart/form-data";
    const withBoundary = type + '; boundary="upload-boundary"';
    entry.request.headers = [{ name: "content-type", value: source === "header" ? withBoundary : type }];
    entry.request.postData = {
      mimeType: source === "mimeType" ? withBoundary : type,
      text: [
        "--upload-boundary",
        'Content-Disposition: form-data; name="tag"',
        "",
        "a+b&c=d",
        "--upload-boundary",
        'Content-Disposition: form-data; name="tag"',
        "",
        "second",
        "--upload-boundary",
        'Content-Disposition: form-data; name="file"; filename="private-name.txt"',
        "Content-Type: text/plain",
        "",
        "private-content",
        "--upload-boundary--",
        "",
      ].join("\r\n"),
    };

    const { spec, yamlSpec } = await generateSpec(input, { strict: true, examples: "multiple" });
    const media = spec.paths["/upload"].post.requestBody.content[type];
    expect(media.schema.properties).toEqual({
      tag: { type: "array", items: { type: "string" } },
      file: { type: "string", format: "binary" },
    });
    expect(media.examples.sample_1.value).toEqual({ tag: ["a+b&c=d", "second"] });
    expect(yamlSpec).not.toContain("private-");
  });

  test("does not treat malformed multipart data as field names or discard valid samples", async () => {
    const input = multipartMergeHar();
    const [first, second] = input.log.entries;
    first.request.postData!.text = "ignored-text";
    second.request.postData = { mimeType: "multipart/form-data", text: "private-body=value" };
    const result = await generateSpec(input, { includeReport: true, examples: "multiple" });
    const media = result.spec.paths["/upload"].post.requestBody.content["multipart/form-data"];
    expect(Object.keys(media.schema.properties).sort()).toEqual(["file", "publish", "title"]);
    expect(result.report!.diagnostics).toMatchObject([
      { code: "schema-fallback", level: "warning", source: { inputIndex: 0, entryIndex: 1 } },
    ]);
    expect(JSON.stringify(result)).not.toContain("private-body");
  });
});
