import { CORE_MCP_TOOLS } from "@the-librarian/core";
import { describe, expect, it } from "vitest";
import { librarianToolSpecs } from "../extensions/librarian/tools.js";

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

  it("matches descriptions, property keys, and required fields verbatim", () => {
    for (const coreTool of CORE_MCP_TOOLS) {
      const piTool = piSpecs.find((t) => t.name === coreTool.name);
      expect(piTool, `missing Pi mirror for ${coreTool.name}`).toBeDefined();
      expect(piTool!.description).toBe(coreTool.description);

      const piSchema = piTool!.parameters as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      const coreProps = Object.keys(coreTool.inputSchema.properties).sort();
      const piProps = Object.keys(piSchema.properties ?? {}).sort();
      expect(piProps, `${coreTool.name} properties mismatch`).toEqual(coreProps);

      const coreRequired = [...(coreTool.inputSchema.required ?? [])].sort();
      const piRequired = [...(piSchema.required ?? [])].sort();
      expect(piRequired, `${coreTool.name} required fields mismatch`).toEqual(coreRequired);
    }
  });
});
