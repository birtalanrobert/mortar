export { databaseEnvSchema, type DatabaseEnv } from './config';
export { snakeCase } from './case';
export { SnakeCaseNamingStrategy } from './naming';
export {
  buildDataSourceOptions,
  createDataSource,
  type CreateDataSourceOptions,
} from './data-source';
export {
  BaseEntity,
  CURRENCY_COLUMN,
  JSON_COLUMN,
  MONEY_AMOUNT_COLUMN,
  TIMESTAMP_COLUMN,
} from './entity';
export { checkDatabaseHealth, type DatabaseHealth } from './health';
export {
  assertMigrationsUpToDate,
  getMigrationStatus,
  runMigrations,
  runMigrationsWithLock,
  type MigrationStatus,
} from './migrations';
export {
  afterCommit,
  bindTransactionManager,
  getTransactionManager,
  isInTransaction,
  joinCommits,
  resolveManager,
  runInTransaction,
  transactionDepth,
  type CommitParticipant,
  type TransactionOptions,
} from './transaction';
export {
  DatabaseModule,
  DatabaseService,
  InjectDataSource,
  InjectDatabase,
  MORTAR_DATA_SOURCE,
  dataSourceToken,
  databaseServiceToken,
  type DatabaseModuleOptions,
} from './nest';
export { TEST_DATABASE_URL, createTestDataSource, isTestDatabaseAvailable } from './testing';

export { isSealed, openSecret, sealSecret, sealingKey, secretsMatch } from './sealed';
export { CreatedAt, TimestampSubscriber, UpdatedAt } from './timestamps';
export { TenantSecrets, type KeyWrapper, type TenantKey } from './tenant-secrets';
export { deleteGuardSql, dropDeleteGuardSql } from './delete-guard';
