import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Har } from "har-format";
import * as YAML from "js-yaml";
import { ConversionError, generateSpec, generateSpecs } from "./index.js";
import type {
  ConversionDiagnostic,
  ConversionReport,
  HarToOpenAPIConfig,
  HarToOpenAPISpec,
  OpenApiOverlay,
} from "./types.js";

type CliFormat = "json" | "yaml";

interface CliDependencies {
  cwd: string;
  stdinIsTTY: boolean;
  readStdin: () => Promise<string>;
  readTextFile: (filePath: string) => Promise<string>;
  writeTextFile: (filePath: string, contents: string) => Promise<void>;
  ensureDir: (directoryPath: string) => Promise<void>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

interface ParsedCliArgs {
  configPath?: string;
  format: CliFormat;
  inputPaths: string[];
  multiSpec: boolean;
  overlayPath?: string;
  outputDir?: string;
  outputPath?: string;
  reportPath?: string;
  overrides: Partial<HarToOpenAPIConfig>;
  showHelp: boolean;
}

const BOOLEAN_FLAG_MAP = {
  "add-servers-to-paths": "addServersToPaths",
  "attempt-to-parameterize-url": "attemptToParameterizeUrl",
  "drop-paths-without-successful-response": "dropPathsWithoutSuccessfulResponse",
  "filter-standard-headers": "filterStandardHeaders",
  "force-all-requests-in-same-spec": "forceAllRequestsInSameSpec",
  "guess-authentication-headers": "guessAuthenticationHeaders",
  "include-non-json-example-responses": "includeNonJsonExampleResponses",
  "infer-parameter-types": "inferParameterTypes",
  "infer-array-parameters": "inferArrayParameters",
  "parse-bracket-parameters": "parseBracketParameters",
  "include-inference-evidence": "includeInferenceEvidence",
  "reusable-schemas": "reusableSchemas",
  strict: "strict",
  validate: "validate",
  "log-errors": "logErrors",
  "relaxed-content-type-json-parse": "relaxedContentTypeJsonParse",
  "relaxed-methods": "relaxedMethods",
} as const satisfies Record<string, keyof HarToOpenAPIConfig>;

const LIST_FLAG_MAP = {
  "exclude-domains": "excludeDomains",
  "ignore-bodies-for-status-codes": "ignoreBodiesForStatusCodes",
  "include-domains": "includeDomains",
  "mime-types": "mimeTypes",
  "security-headers": "securityHeaders",
} as const satisfies Record<string, keyof HarToOpenAPIConfig>;

const NUMBER_FLAG_MAP = {
  "min-length-for-numeric-path": "minLengthForNumericPath",
  "max-examples": "maxExamples",
  "max-example-bytes": "maxExampleBytes",
} as const satisfies Record<string, keyof HarToOpenAPIConfig>;

const STRING_FLAG_MAP = {
  "info-description": "infoDescription",
  "info-title": "infoTitle",
  "info-version": "infoVersion",
  "openapi-version": "openapiVersion",
} as const satisfies Record<string, keyof HarToOpenAPIConfig>;

const HELP_TEXT = `Usage: har-to-openapi [input.har ...|-] [options]

Merge HAR captures and convert them to OpenAPI documents.

Options:
  -h, --help                                     Show this help output
  -f, --format <yaml|json>                       Output format (default: yaml)
  -o, --output <file>                            Write a single generated spec to a file
      --output-dir <dir>                         Write multi-spec output files into a directory
      --config <file>                            Load HarToOpenAPIConfig from a JSON or YAML file
      --overlay <file>                           Apply an OpenAPI Overlay 1.0 JSON or YAML file
      --report <file|->                          Write a JSON conversion report (- uses stderr)
      --multi-spec                               Generate one spec per detected domain
      --reusable-schemas                         Extract shared object schemas into components.schemas
      --examples <single|multiple|none>          Example mode (default: single)
      --max-examples <number>                    Maximum examples per location (default: 5)
      --max-example-bytes <number>               Maximum bytes per example (multiple default: 16384)
      --infer-array-parameters                   Infer arrays from repeated query and form fields (default)
      --no-infer-array-parameters                Disable repeated-parameter array inference
      --parse-bracket-parameters                 Parse one-level query objects and [] array names
      --requiredness <legacy|optional|observed>   Field/body requiredness policy (default: legacy)
      --include-inference-evidence               Include sample counts and field-presence evidence
      --validate                                 Validate generated OpenAPI documents
      --strict                                   Validate and fail on warnings, errors, or no output
      --include-domains <list>                   Only include exact hostnames
      --exclude-domains <list>                   Skip exact hostnames
      --force-all-requests-in-same-spec          Collapse all requests into one spec
      --no-force-all-requests-in-same-spec       Disable collapsed single-spec generation
      --info-title <text>                        Override info.title (supports {domain}, {generatedAt})
      --info-version <text>                      Override info.version (supports {domain}, {generatedAt})
      --info-description <text>                  Override info.description (supports {domain}, {generatedAt})
      --openapi-version <3.0.0|3.1.0>           Generated OpenAPI version (default: 3.0.0)
      --add-servers-to-paths                     Add servers entries to operations
      --no-add-servers-to-paths                  Disable operation-level servers entries
      --guess-authentication-headers             Enable auth header detection
      --no-guess-authentication-headers          Disable auth header detection
      --relaxed-methods                          Allow non-standard HTTP methods
      --no-relaxed-methods                       Disable non-standard HTTP methods
      --relaxed-content-type-json-parse          Try JSON parsing for non-JSON content types
      --no-relaxed-content-type-json-parse       Disable relaxed content-type JSON parsing
      --filter-standard-headers                  Exclude standard headers from parameters
      --no-filter-standard-headers               Keep standard headers in parameters
      --log-errors                               Log parsing errors to stderr
      --no-log-errors                            Disable parsing error logs
      --attempt-to-parameterize-url              Detect path parameters from URL segments
      --no-attempt-to-parameterize-url           Disable URL parameterization
      --infer-parameter-types                    Infer scalar parameter types when values are unambiguous
      --no-infer-parameter-types                 Keep inferred parameters as strings
      --drop-paths-without-successful-response   Exclude paths without 2xx responses
      --no-drop-paths-without-successful-response
                                                  Keep paths without successful responses
      --include-non-json-example-responses       Include examples for non-JSON text responses
      --no-include-non-json-example-responses    Omit non-JSON text response examples
      --ignore-bodies-for-status-codes <list>    Comma-separated status codes
      --mime-types <list>                        Comma-separated response MIME types
      --security-headers <list>                  Comma-separated security header names
      --min-length-for-numeric-path <number>     Minimum length before numeric path parts become params

Advanced options like schemaNames, redact, tags, urlFilter, and pathReplace use --config.
Config and overlay files can be JSON or YAML. Boolean flags also accept --no- prefixes.
Pass multiple file paths (including shell-expanded globs) to merge captures; use '-' once for stdin.

Examples:
  har-to-openapi capture.har > openapi.yaml
  har-to-openapi capture.har --format json --output openapi.json
  har-to-openapi captures/*.har --reusable-schemas --output openapi.yaml
  har-to-openapi capture.har --overlay customizations.yaml --strict --report report.json
  har-to-openapi test/data/base-path.har --multi-spec --output-dir generated
  cat capture.har | har-to-openapi --config har-to-openapi.config.json
`;

const readStream = async (stream: NodeJS.ReadStream) => {
  let output = "";
  const decoder = new StringDecoder("utf8");

  for await (const chunk of stream) {
    output += typeof chunk === "string" ? chunk : decoder.write(chunk);
  }

  return output + decoder.end();
};

const defaultDependencies: CliDependencies = {
  cwd: process.cwd(),
  stdinIsTTY: Boolean(process.stdin.isTTY),
  readStdin: async () => readStream(process.stdin),
  readTextFile: async (filePath: string) => readFile(filePath, { encoding: "utf8" }),
  writeTextFile: async (filePath: string, contents: string) => writeFile(filePath, contents, { encoding: "utf8" }),
  ensureDir: async (directoryPath: string) => {
    await mkdir(directoryPath, { recursive: true });
  },
  stdout: (text: string) => {
    process.stdout.write(text);
  },
  stderr: (text: string) => {
    process.stderr.write(text);
  },
};

const getDependencies = (overrides?: Partial<CliDependencies>): CliDependencies => {
  return { ...defaultDependencies, ...overrides };
};

const resolveFromCwd = (cwd: string, targetPath: string) => {
  if (targetPath === "-") {
    return targetPath;
  }
  return path.resolve(cwd, targetPath);
};

// stat follows symlinks and identifies hard links and case aliases on the current filesystem.
const fileIdentity = async (file: string) => {
  try {
    const { dev, ino } = await stat(file, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    // For missing files, compare normalized paths and let the read/write report any I/O error.
    return file;
  }
};

const normalizeFormat = (value: string): CliFormat => {
  if (value === "json" || value === "yaml") {
    return value;
  }
  throw new Error(`Unsupported format "${value}". Use "yaml" or "json".`);
};

const parseStringList = (value: string) => {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
};

const parseNumberList = (value: string) => {
  const numbers = parseStringList(value).map((part) => Number(part));
  if (numbers.some((entry) => Number.isNaN(entry))) {
    throw new Error(`Expected a comma-separated list of numbers, received "${value}".`);
  }
  return numbers;
};

const parseNumericValue = (value: string) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected a number, received "${value}".`);
  }
  return parsed;
};

const parseOpenApiVersion = (value: string) => {
  if (value === "3.0.0" || value === "3.1.0") {
    return value;
  }

  throw new Error(`Unsupported OpenAPI version "${value}". Use "3.0.0" or "3.1.0".`);
};

const takeNextValue = (argv: string[], index: number, flag: string, allowStdinMarker = false) => {
  const next = argv[index + 1];
  if (!next || (next.startsWith("-") && !(allowStdinMarker && next === "-"))) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return next;
};

const parseCliArgs = (argv: string[]): ParsedCliArgs => {
  const parsed: ParsedCliArgs = {
    format: "yaml",
    inputPaths: [],
    multiSpec: false,
    overrides: {},
    showHelp: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    switch (argument) {
      case "--":
        parsed.inputPaths.push(...argv.slice(index + 1));
        index = argv.length;
        continue;
      case "-h":
      case "--help":
        parsed.showHelp = true;
        continue;
      case "-f":
      case "--format":
        parsed.format = normalizeFormat(takeNextValue(argv, index, argument));
        index += 1;
        continue;
      case "-o":
      case "--output":
        parsed.outputPath = takeNextValue(argv, index, argument);
        index += 1;
        continue;
      case "--output-dir":
        parsed.outputDir = takeNextValue(argv, index, argument);
        index += 1;
        continue;
      case "--config":
        parsed.configPath = takeNextValue(argv, index, argument);
        index += 1;
        continue;
      case "--overlay":
        parsed.overlayPath = takeNextValue(argv, index, argument);
        index += 1;
        continue;
      case "--report":
        parsed.reportPath = takeNextValue(argv, index, argument, true);
        index += 1;
        continue;
      case "--examples": {
        const value = takeNextValue(argv, index, argument);
        if (value !== "single" && value !== "multiple" && value !== "none") {
          throw new Error(`Unsupported examples mode "${value}". Use "single", "multiple", or "none".`);
        }
        parsed.overrides.examples = value;
        index += 1;
        continue;
      }
      case "--requiredness": {
        const value = takeNextValue(argv, index, argument);
        if (value !== "legacy" && value !== "optional" && value !== "observed") {
          throw new Error(`Unsupported requiredness policy "${value}". Use "legacy", "optional", or "observed".`);
        }
        parsed.overrides.requiredness = value;
        index += 1;
        continue;
      }
      case "--multi-spec":
        parsed.multiSpec = true;
        continue;
      default:
        break;
    }

    if (argument.startsWith("--no-")) {
      const flag = argument.slice("--no-".length) as keyof typeof BOOLEAN_FLAG_MAP;
      if (!Object.hasOwn(BOOLEAN_FLAG_MAP, flag)) {
        throw new Error(`Unknown option "${argument}".`);
      }
      const configKey = BOOLEAN_FLAG_MAP[flag];
      parsed.overrides[configKey] = false;
      continue;
    }

    if (argument.startsWith("--")) {
      const flag = argument.slice("--".length);

      if (Object.hasOwn(BOOLEAN_FLAG_MAP, flag)) {
        const configKey = BOOLEAN_FLAG_MAP[flag as keyof typeof BOOLEAN_FLAG_MAP];
        parsed.overrides[configKey] = true;
        continue;
      }

      if (Object.hasOwn(LIST_FLAG_MAP, flag)) {
        const configKey = LIST_FLAG_MAP[flag as keyof typeof LIST_FLAG_MAP];
        const value = takeNextValue(argv, index, argument);
        switch (configKey) {
          case "excludeDomains":
            parsed.overrides.excludeDomains = parseStringList(value);
            break;
          case "ignoreBodiesForStatusCodes":
            parsed.overrides.ignoreBodiesForStatusCodes = parseNumberList(value);
            break;
          case "includeDomains":
            parsed.overrides.includeDomains = parseStringList(value);
            break;
          case "mimeTypes":
            parsed.overrides.mimeTypes = parseStringList(value);
            break;
          case "securityHeaders":
            parsed.overrides.securityHeaders = parseStringList(value);
            break;
        }
        index += 1;
        continue;
      }

      if (Object.hasOwn(NUMBER_FLAG_MAP, flag)) {
        const configKey = NUMBER_FLAG_MAP[flag as keyof typeof NUMBER_FLAG_MAP];
        const value = parseNumericValue(takeNextValue(argv, index, argument));
        if (configKey !== "minLengthForNumericPath" && (!Number.isInteger(value) || value < 1)) {
          throw new Error(`Expected a positive integer for ${argument}.`);
        }
        parsed.overrides[configKey] = value;
        index += 1;
        continue;
      }

      if (Object.hasOwn(STRING_FLAG_MAP, flag)) {
        const configKey = STRING_FLAG_MAP[flag as keyof typeof STRING_FLAG_MAP];
        const value = takeNextValue(argv, index, argument);
        if (configKey === "openapiVersion") {
          parsed.overrides.openapiVersion = parseOpenApiVersion(value);
        } else {
          parsed.overrides[configKey] = value;
        }
        index += 1;
        continue;
      }

      throw new Error(`Unknown option "${argument}".`);
    }

    parsed.inputPaths.push(argument);
  }

  if (parsed.inputPaths.filter((inputPath) => inputPath === "-").length > 1) {
    throw new Error(`Stdin can only be used once. Pass at most one '-' input.`);
  }

  if (parsed.outputPath && parsed.outputDir) {
    throw new Error(`Use either --output or --output-dir, not both.`);
  }

  if (parsed.multiSpec && parsed.outputPath) {
    throw new Error(`--multi-spec cannot be combined with --output. Use --output-dir or stdout.`);
  }

  if (parsed.outputDir && !parsed.multiSpec) {
    throw new Error(`--output-dir requires --multi-spec. Use --output for a single spec.`);
  }

  return parsed;
};

const loadObjectFile = async (
  filePath: string,
  kind: "config" | "overlay",
  dependencies: CliDependencies,
  diagnostics: ConversionDiagnostic[],
): Promise<Record<string, unknown>> => {
  let rawConfig: string;
  try {
    rawConfig = await dependencies.readTextFile(resolveFromCwd(dependencies.cwd, filePath));
  } catch {
    diagnostics.push({
      level: "error",
      code: `${kind}-read-failed`,
      message: `Could not read ${kind} file ${filePath}.`,
    });
    return {};
  }
  let parsedConfig: unknown;
  try {
    parsedConfig = JSON.parse(rawConfig);
  } catch {
    try {
      parsedConfig = YAML.load(rawConfig, { schema: YAML.CORE_SCHEMA.withTags(YAML.mergeTag) });
    } catch {
      // YAML errors may quote the contents of the file, including private values.
    }
  }
  if (parsedConfig && typeof parsedConfig === "object" && !Array.isArray(parsedConfig)) {
    return parsedConfig as Record<string, unknown>;
  }
  diagnostics.push({
    level: "error",
    code: `invalid-${kind}`,
    message: `Expected ${filePath} to contain a JSON or YAML object.`,
  });
  return {};
};

const loadHar = async (
  inputPath: string,
  inputIndex: number,
  dependencies: CliDependencies,
): Promise<{ har: Har } | { diagnostic: ConversionDiagnostic }> => {
  const source = { inputIndex, sourceName: inputPath === "-" ? "stdin" : inputPath };
  let input: string;
  try {
    input =
      inputPath === "-"
        ? await dependencies.readStdin()
        : await dependencies.readTextFile(resolveFromCwd(dependencies.cwd, inputPath));
  } catch {
    return {
      diagnostic: { level: "error", code: "input-read-failed", message: "Input capture could not be read.", source },
    };
  }
  try {
    return { har: JSON.parse(input.replace(/^\uFEFF/, "")) as Har };
  } catch {
    return {
      diagnostic: {
        level: "error",
        code: "invalid-har-json",
        message: "Input capture does not contain valid JSON.",
        source,
      },
    };
  }
};

const withTrailingNewline = (value: string) => {
  return value.endsWith("\n") ? value : `${value}\n`;
};

const renderSpec = (spec: HarToOpenAPISpec, format: CliFormat) => {
  if (format === "json") {
    return withTrailingNewline(JSON.stringify(spec.spec, null, 2));
  }

  return withTrailingNewline(spec.yamlSpec);
};

const sanitizeFileSegment = (value: string) => {
  const sanitized = value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized || "spec";
};

const getSpecFilename = (spec: HarToOpenAPISpec, index: number, format: CliFormat) => {
  const extension = format === "json" ? "json" : "yaml";
  // URL encoding is reversible, so distinct domains cannot collapse to the
  // same filename as they can when punctuation is replaced with hyphens.
  const basename = spec.domain ? encodeURIComponent(spec.domain) : sanitizeFileSegment(`spec-${index + 1}`);
  return `${basename}.${extension}`;
};

export const runCli = async (argv = process.argv.slice(2), overrides?: Partial<CliDependencies>): Promise<number> => {
  const dependencies = getDependencies(overrides);
  const identify = overrides?.writeTextFile ? async (file: string) => file : fileIdentity;
  let outputPaths: string[] = [];
  let reportPath: string | undefined;
  let report: ConversionReport | undefined;
  let reportWritten = false;

  const checkReportPath = async (outputIds: string[]) => {
    if (reportPath && reportPath !== "-" && outputIds.includes(await identify(reportPath))) {
      reportPath = undefined;
      throw new Error("--report must not overwrite a generated spec file.");
    }
  };

  const writeReport = async () => {
    if (!reportPath || !report || reportWritten) {
      return;
    }
    const contents = withTrailingNewline(JSON.stringify(report, null, 2));
    if (reportPath === "-") {
      dependencies.stderr(contents);
    } else {
      // Two previously missing paths can refer to the same file once the spec exists.
      await checkReportPath(await Promise.all(outputPaths.map(identify)));
      await dependencies.writeTextFile(reportPath, contents);
    }
    reportWritten = true;
  };

  try {
    const parsedArgs = parseCliArgs(argv);
    reportPath = parsedArgs.reportPath && resolveFromCwd(dependencies.cwd, parsedArgs.reportPath);

    if (parsedArgs.showHelp) {
      dependencies.stdout(HELP_TEXT);
      return 0;
    }

    if (parsedArgs.inputPaths.length === 0) {
      if (dependencies.stdinIsTTY) {
        throw new Error(`Missing HAR input path. Pass file paths or pipe HAR JSON over stdin.`);
      }
      parsedArgs.inputPaths.push("-");
    }
    const sourcePaths = [...parsedArgs.inputPaths, parsedArgs.configPath, parsedArgs.overlayPath]
      .filter((file): file is string => file !== undefined && file !== "-")
      .map((file) => resolveFromCwd(dependencies.cwd, file));
    const writesToDisk = parsedArgs.outputPath || parsedArgs.outputDir || (reportPath && reportPath !== "-");
    const sourceIds = new Set(writesToDisk ? await Promise.all(sourcePaths.map(identify)) : []);
    const checkOutputs = async (paths: string[]) => {
      const ids = await Promise.all(paths.map(identify));
      await checkReportPath(ids);
      if (ids.some((id) => sourceIds.has(id))) {
        throw new Error("Generated specs must not overwrite a capture, config, or overlay file.");
      }
      if (new Set(ids).size !== ids.length) {
        throw new Error("Generated specs must use different output files.");
      }
      outputPaths = paths;
    };
    const resolvedOutputPath = parsedArgs.outputPath && resolveFromCwd(dependencies.cwd, parsedArgs.outputPath);
    if (reportPath && reportPath !== "-" && sourceIds.has(await identify(reportPath))) {
      throw new Error("The report must not overwrite a capture, config, or overlay file.");
    }
    if (resolvedOutputPath) {
      await checkOutputs([resolvedOutputPath]);
    }

    const loadedInputs = await Promise.all(
      parsedArgs.inputPaths.map((inputPath, inputIndex) => loadHar(inputPath, inputIndex, dependencies)),
    );
    const inputDiagnostics = loadedInputs.flatMap((input) => ("diagnostic" in input ? [input.diagnostic] : []));
    const fileConfig = parsedArgs.configPath
      ? await loadObjectFile(parsedArgs.configPath, "config", dependencies, inputDiagnostics)
      : {};
    const overlay = parsedArgs.overlayPath
      ? await loadObjectFile(parsedArgs.overlayPath, "overlay", dependencies, inputDiagnostics)
      : undefined;
    if (inputDiagnostics.length) {
      report = {
        inputCount: parsedArgs.inputPaths.length,
        totalEntries: 0,
        processedEntries: 0,
        filteredEntries: 0,
        failedEntries: 0,
        operations: 0,
        specs: 0,
        diagnostics: inputDiagnostics,
      };
      throw new ConversionError(report);
    }
    const captures = loadedInputs.flatMap((input) => ("har" in input ? [input.har] : []));
    const config: Partial<HarToOpenAPIConfig> = {
      ...fileConfig,
      ...parsedArgs.overrides,
      sourceNames: parsedArgs.inputPaths.map((inputPath) => (inputPath === "-" ? "stdin" : inputPath)),
      onReport: (conversionReport) => {
        report = conversionReport;
      },
    };
    if (overlay) {
      config.overlay = overlay as unknown as OpenApiOverlay;
    }
    // The JSON report already contains all diagnostics. Keep stderr machine-readable.
    if (reportPath === "-" && config.logErrors === true) {
      config.logErrors = false;
    }

    if (parsedArgs.multiSpec) {
      const specs = await generateSpecs(captures, config);

      if (parsedArgs.outputDir) {
        const resolvedOutputDir = resolveFromCwd(dependencies.cwd, parsedArgs.outputDir);
        const destinations = specs.map((spec, index) =>
          path.join(resolvedOutputDir, getSpecFilename(spec, index, parsedArgs.format)),
        );
        await checkOutputs(destinations);
        await dependencies.ensureDir(resolvedOutputDir);

        await Promise.all(
          specs.map(async (spec, index) => {
            await dependencies.writeTextFile(destinations[index], renderSpec(spec, parsedArgs.format));
          }),
        );
      } else if (parsedArgs.format === "json") {
        dependencies.stdout(
          withTrailingNewline(
            JSON.stringify(
              specs.map((spec) => spec.spec),
              null,
              2,
            ),
          ),
        );
      } else {
        const yamlOutput = specs.map((spec) => spec.yamlSpec.trimEnd()).join("\n---\n");
        dependencies.stdout(withTrailingNewline(yamlOutput));
      }

      await writeReport();
      return 0;
    }

    const spec = await generateSpec(captures, config);
    const output = renderSpec(spec, parsedArgs.format);

    if (resolvedOutputPath) {
      await dependencies.writeTextFile(resolvedOutputPath, output);
    } else {
      dependencies.stdout(output);
    }

    await writeReport();
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (report && !(error instanceof ConversionError)) {
      report.diagnostics.push({ level: "error", code: "output-write-failed", message });
    }
    try {
      await writeReport();
    } catch (reportError) {
      const reportMessage = reportError instanceof Error ? reportError.message : String(reportError);
      dependencies.stderr(`Could not write conversion report: ${reportMessage}\n`);
    }
    if (reportPath !== "-" || !reportWritten) {
      dependencies.stderr(`${message}\n`);
    }
    return 1;
  }
};
