import { Schema } from "effect";

export class PersistenceOpenError extends Schema.TaggedError<PersistenceOpenError>()(
  "PersistenceOpenError",
  {
    path: Schema.String,
    reason: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export class PersistenceMigrationError extends Schema.TaggedError<PersistenceMigrationError>()(
  "PersistenceMigrationError",
  {
    migration: Schema.String,
    reason: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export class PersistenceQueryError extends Schema.TaggedError<PersistenceQueryError>()(
  "PersistenceQueryError",
  {
    operation: Schema.String,
    reason: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export class PersistenceValidationError extends Schema.TaggedError<PersistenceValidationError>()(
  "PersistenceValidationError",
  {
    operation: Schema.String,
    reason: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export class SnapshotNotFoundError extends Schema.TaggedError<SnapshotNotFoundError>()(
  "SnapshotNotFoundError",
  {
    id: Schema.String,
  },
) {}

export type PersistenceError =
  | PersistenceOpenError
  | PersistenceMigrationError
  | PersistenceQueryError
  | PersistenceValidationError
  | SnapshotNotFoundError;

export { errorReason } from "@vscope/shared";
