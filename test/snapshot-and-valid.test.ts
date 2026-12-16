import { describe, test } from "vitest";
import { generateSpec } from "../src/index.js";
import { allTestHars, OpenAPISchemaValidator, snapshotRedaction } from "./test-utils.js";

describe("Snapshots and validity", async () => {
  const hars = allTestHars();
  const validator = new OpenAPISchemaValidator({
    version: 3,
  });
  await Promise.all(
    hars.map(async (entry) => {
      const { file, har } = entry;
      const spec = await generateSpec(har, { redact: snapshotRedaction });
      test(`Sample API ${file} matches snapshot`, ({ expect }) => {
        expect(spec).toMatchSnapshot();
      });
      test(`Sample API ${file} is valid schema`, ({ expect }) => {
        const result = validator.validate(spec.spec as any);
        expect(result.errors).toHaveLength(0);
      });
    }),
  );
});
