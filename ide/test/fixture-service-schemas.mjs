// The account and checker names belong to the example, never the compiler.
import { serviceSchemas } from "../cargo-schema.mjs";
export const {
  paths:schemaPaths, generator:schemaGenerator, externs:schemaExterns,
  generate:generateTicketSchemas,
} = serviceSchemas("tickets", "verify-tkt");
