import { readOctalModes } from "@clowder/config/yaml-modes";
import YAML from "yaml";
import type { DocumentOptions, ParseOptions, SchemaOptions } from "yaml";

/** Parses a Compose file to read or edit it, with its file modes as Compose reads them. */
export function parseComposeDocument(
    compose: string,
    options?: ParseOptions & DocumentOptions & SchemaOptions,
) {
    return readOctalModes(YAML.parseDocument(compose, options));
}
