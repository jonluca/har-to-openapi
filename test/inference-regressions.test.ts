import { describe, expect, test } from "vitest";
import type { OperationObject, ParameterObject } from "@loopback/openapi-v3-types";
import type { Har } from "har-format";
import { addQueryStringParams, buildRequestBodyFromSamples } from "../src/helpers.js";
import type { BodySample } from "../src/helpers.js";
import { generateSpec } from "../src/index.js";
import type { InternalConfig } from "../src/types.js";

const config = (overrides: Partial<InternalConfig> = {}): InternalConfig =>
  ({ inferParameterTypes: true, ...overrides }) as InternalConfig;
const operation = () => ({ responses: {}, parameters: [] }) as OperationObject;
const details = { urlPath: "/items", method: "post" };

describe("inference regressions", () => {
  test.each(["3.0.0", "3.1.0"] as const)(
    "keeps observations independent when sibling objects share a schema in OpenAPI %s",
    async (openapiVersion) => {
      const mimeType = "application/json";
      const samples = [
        { buyer: { id: 1 }, seller: { id: 2 } },
        { buyer: { id: 3 }, seller: {} },
      ];
      const result = await buildRequestBodyFromSamples(
        samples.map((sample) => ({ postData: { mimeType, text: JSON.stringify(sample) } })),
        details,
        config({ openapiVersion, requiredness: "observed", includeInferenceEvidence: true }),
      );
      const schema = result!.content[mimeType].schema;
      expect(schema).toMatchObject({
        properties: {
          buyer: {
            required: ["id"],
            "x-har-observations": { fields: { id: { presentCount: 2, presenceRatio: 1 } } },
          },
          seller: {
            "x-har-observations": { fields: { id: { presentCount: 1, presenceRatio: 0.5 } } },
          },
        },
      });
      expect(schema).not.toHaveProperty("properties.seller.required");
    },
  );

  test("keeps form fields named __proto__ when sorting the generated spec", async () => {
    const mimeType = "application/x-www-form-urlencoded";
    const capture = {
      log: {
        entries: [
          {
            request: { method: "POST", url: "https://example.com/items", postData: { mimeType, text: "__proto__=1" } },
            response: { status: 204 },
          },
        ],
      },
    } as unknown as Har;
    const { spec } = await generateSpec(capture, { examples: "multiple", includeInferenceEvidence: true });
    const media = spec.paths["/items"].post.requestBody.content[mimeType];
    expect(Object.keys(media.schema.properties)).toEqual(["__proto__"]);
    expect(Object.keys(media.schema["x-har-observations"].fields)).toEqual(["__proto__"]);
    expect(media.examples.sample_1.value).toEqual({ ["__proto__"]: 1 });
  });

  test.each(["3.0.0", "3.1.0"] as const)(
    "preserves nested JSON keys named __proto__ and similar names in OpenAPI %s",
    async (openapiVersion) => {
      const mimeType = "application/json";
      const sample = { ["__proto__"]: { ["__proto__"]: 2 }, __proto___: "ordinary", text: "__proto__" };
      const result = await buildRequestBodyFromSamples(
        [{ postData: { mimeType, text: JSON.stringify(sample) } }],
        details,
        config({ openapiVersion, requiredness: "observed" }),
      );
      const content = result!.content[mimeType];
      expect(content.example).toEqual(sample);
      expect(content.schema).toMatchObject({
        properties: {
          ["__proto__"]: { properties: { ["__proto__"]: { type: "integer" } }, required: ["__proto__"] },
          __proto___: { type: "string" },
          text: { type: "string" },
        },
        required: expect.arrayContaining(["__proto__", "__proto___", "text"]),
      });
    },
  );

  test("drops the previous scalar default when a repeated query parameter becomes an array", () => {
    const op = operation();
    addQueryStringParams(op, [{ name: "id", value: "23" }], config());
    addQueryStringParams(
      op,
      [
        { name: "id", value: "1" },
        { name: "id", value: "2" },
      ],
      config(),
    );

    expect((op.parameters![0] as ParameterObject).schema).toEqual({
      type: "array",
      items: { type: "integer" },
      default: [1, 2],
    });
  });

  test.each(["1e309", "-1e309"])("keeps non-finite numeric query value %s as a string", (value) => {
    const op = operation();
    addQueryStringParams(op, [{ name: "value", value }], config());

    expect(op.parameters![0]).toMatchObject({
      example: value,
      schema: { type: "string", default: value },
    });
    expect(JSON.parse(JSON.stringify(op)).parameters[0].example).toBe(value);
  });

  test.each(["1e3", "+12", "TRUE", " 12 "])(
    "preserves the captured spelling %s after a query schema widens",
    (value) => {
      const op = operation();
      addQueryStringParams(op, [{ name: "value", value: "all" }], config());
      addQueryStringParams(op, [{ name: "value", value }], config());

      expect(op.parameters![0]).toMatchObject({
        example: value,
        schema: { type: "string", default: value },
      });
    },
  );

  test("preserves raw repeated and bracket property examples when their item schemas widen", () => {
    const op = operation();
    const settings = config({ parseBracketParameters: true });
    addQueryStringParams(
      op,
      [
        { name: "values", value: "all" },
        { name: "filter[count]", value: "all" },
      ],
      settings,
    );
    addQueryStringParams(
      op,
      [
        { name: "values", value: "1e3" },
        { name: "values", value: "+12" },
        { name: "filter[count]", value: "1e3" },
      ],
      settings,
    );

    const parameters = op.parameters as ParameterObject[];
    expect(parameters.find((item) => item.name === "values")).toMatchObject({
      schema: { type: "array", items: { type: "string" } },
      example: ["1e3", "+12"],
    });
    expect(parameters.find((item) => item.name === "filter")).toMatchObject({
      style: "deepObject",
      schema: { type: "object", properties: { count: { type: "string" } } },
      example: { count: "1e3" },
    });
  });

  test.each(["text", "params"])(
    "counts empty forms captured through %s when inferring required fields",
    async (representation) => {
      const mimeType = "application/x-www-form-urlencoded";
      const empty = representation === "text" ? { mimeType, text: "" } : { mimeType, params: [] };
      const result = await buildRequestBodyFromSamples(
        [{ postData: { mimeType, text: "tag=one" } }, { postData: empty }],
        details,
        config({ requiredness: "observed", includeInferenceEvidence: true, examples: "multiple" }),
      );
      const content = result!.content[mimeType];
      expect(content.schema).toMatchObject({
        properties: { tag: { type: "string" } },
        "x-har-observations": {
          sampleCount: 2,
          fields: { tag: { presentCount: 1, presenceRatio: 0.5 } },
        },
      });
      expect(content.schema).not.toHaveProperty("required");
      expect(content.examples).toBeDefined();
      expect(Object.values(content.examples!).map((item: any) => item.value)).toContainEqual({});
    },
  );

  test("decodes base64 form content before interpreting its fields", async () => {
    const mimeType = "application/x-www-form-urlencoded";
    const result = await buildRequestBodyFromSamples(
      [
        {
          postData: {
            mimeType,
            encoding: "base64",
            size: 10,
            text: Buffer.from("count=2&active=true").toString("base64"),
          },
        } as BodySample,
      ],
      details,
      config({ examples: "multiple" }),
    );
    expect(result!.content[mimeType]).toMatchObject({
      schema: { properties: { count: { type: "integer" }, active: { type: "boolean" } } },
      examples: { sample_1: { value: { count: 2, active: true } } },
    });
  });
});
