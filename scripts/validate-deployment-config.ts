import { validateProductionDeploymentConfig } from '@/server/config/deployment-validator';

const roleArg = process.argv.includes('--worker') ? 'worker' : 'app';
const strict = process.argv.includes('--strict') || process.env.NODE_ENV === 'production';

const report = validateProductionDeploymentConfig(process.env, {
  role: roleArg,
  strictProduction: strict,
});

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

if (!report.valid) {
  process.exit(1);
}
