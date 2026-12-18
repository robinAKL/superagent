import pg from 'pg';
const admin = new pg.Client({ connectionString: 'postgres://postgres@localhost:5433/postgres' });
await admin.connect();
const name = 'sa_v2_legacy_dryrun';
await admin.query(`DROP DATABASE IF EXISTS ${name}`);
await admin.query(`CREATE DATABASE ${name}`);
console.log('created', name);
await admin.end();
