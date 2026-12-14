import { CORE_MCP_TOOLS } from "@the-librarian/core";
import { describe, expect, it } from "vitest";
import { librarianToolSpecs } from "../extensions/librarian/tools.js";

function normalizeSchema(schema: Record<string, unknown>): Record<string, unknown> {
  // Strip TypeBox symbols so we compare the exact JSON Schema structure emitted on the wire.
  return JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
}

function normalizedPropShape(prop: Record<string, unknown>): Record<string, unknown> {
  const enumVals = Array.isArray(prop.anyOf)
    ? (prop.anyOf as Array<{ const: string }>).map((x) => x.const)
    : prop.enum;
  const items = prop.items as Record<string, unknown> | undefined;
  return {
    type: enumVals ? "enum" : prop.type,
    enum: enumVals ?? null,
    minimum: prop.minimum ?? null,
    maximum: prop.maximum ?? null,
    minItems: prop.minItems ?? null,
    maxItems: prop.maxItems ?? null,
    itemsAdditionalProperties: items?.additionalProperties ?? null,
    itemsRequired: items?.required ?? null,
    itemsPropKeys: items?.properties
      ? Object.keys(items.properties as Record<string, unknown>).sort()
      : null,
  };
}

describe("Pi tool mirror schema parity with @the-librarian/core CORE_MCP_TOOLS", () => {
  const piSpecs = librarianToolSpecs();

  it("exposes the exact 4 sacred read-only MCP tool names and zero write tools", () => {
    expect(piSpecs.map((t) => t.name)).toEqual(CORE_MCP_TOOLS.map((t) => t.name));
    expect(piSpecs.map((t) => t.name)).toEqual([
      "list_sessions",
      "search_sessions",
      "read_session",
      "query_sessions",
    ]);
  });

  it("matches descriptions, nested properties, enums, bounds, additionalProperties, and required fields", () => {
    for (const coreTool of CORE_MCP_TOOLS) {
      const piTool = piSpecs.find((t) => t.name === coreTool.name);
      expect(piTool, `missing Pi mirror for ${coreTool.name}`).toBeDefined();
      expect(piTool!.description).toBe(coreTool.description);

      const piJson = normalizeSchema(piTool!.parameters as unknown as Record<string, unknown>);
      const coreJson = normalizeSchema(coreTool.inputSchema as unknown as Record<string, unknown>);

      expect(piJson.type).toBe(coreJson.type);
      expect(piJson.additionalProperties).toBe(coreJson.additionalProperties);
      expect([...((piJson.required as string[] | undefined) ?? [])].sort()).toEqual(
        [...((coreJson.required as string[] | undefined) ?? [])].sort(),
      );

      const piProps = (piJson.properties ?? {}) as Record<string, Record<string, unknown>>;
      const coreProps = (coreJson.properties ?? {}) as Record<string, Record<string, unknown>>;
      expect(Object.keys(piProps).sort()).toEqual(Object.keys(coreProps).sort());

      for (const [propName, coreProp] of Object.entries(coreProps)) {
        expect(
          normalizedPropShape(piProps[propName]!),
          `${coreTool.name}.${propName} schema mismatch`,
        ).toEqual(normalizedPropShape(coreProp));
      }
    }
  });
});
