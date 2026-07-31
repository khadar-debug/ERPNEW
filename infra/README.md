# infra/ — CloudFormation for Rooman ERP

| File | What it is |
|---|---|
| [rooman-erp.cfn.yaml](rooman-erp.cfn.yaml) | The full template: EC2 + RDS + S3 + security groups + instance role + Elastic IP. **Validated** with `aws cloudformation validate-template`. |
| [deployed-postgres-stack.yaml](deployed-postgres-stack.yaml) | The template of the stack **already deployed** (`postgres`), pulled from the live account for the record. Do not deploy this. |

Account `011266921462`, region `ap-south-1`. Everything below was read from the
live account on 2026-07-31, not inferred from the code.

## A stack already exists

There is a CloudFormation stack named **`postgres`** (`CREATE_COMPLETE`, created
2026-07-08): *"Rooman ERP (sahana-erp) — one RDS PostgreSQL instance and one S3
bucket."* Its template was not in this repo. It manages 4 of the 10 resources the
application actually needs:

| Resource | Logical ID | Physical ID | In a stack? |
|---|---|---|---|
| RDS PostgreSQL 18.3, db.t4g.micro, 20 GiB gp3 | `SahanaErpRdsInstance` | `sahana-erp-rds` | ✅ `postgres` |
| S3 uploads bucket | `SahanaErpS3Bucket` | `sahana-erp-s3-bucket` | ✅ `postgres` |
| DB security group | `SahanaErpDbSecurityGroup` | `sg-034eaf32afa24ce48` | ✅ `postgres` |
| DB subnet group | `SahanaErpDbSubnetGroup` | `postgres-sahanaerp...` | ✅ `postgres` |
| EC2 app host, t3.micro, Ubuntu 26.04 | — | `i-0fd5c7f32fc4bf271` | ❌ by hand |
| App security group | — | `sg-082fa3a249f5e3136` (`launch-wizard-22`) | ❌ by hand |
| Instance role + profile | — | `EC2-SSM-Role` | ❌ by hand |
| Elastic IP `3.111.103.4` | — | `eipalloc-0eddfae9011f2827f` | ❌ by hand |

The name `launch-wizard-22` is the giveaway: the host was created through the
console launch wizard and never captured anywhere.

## ⚠️ Two live drift findings — the database is exposed to the internet

`aws cloudformation detect-stack-drift` on `postgres` returns **MODIFIED** for two
resources. Both changes move in the same direction, and together they mean the
production ERP database is reachable from anywhere on the internet:

| Resource | Declared | Actually live |
|---|---|---|
| `SahanaErpRdsInstance` | `PubliclyAccessible: false` | **`true`** |
| `SahanaErpDbSecurityGroup` | one rule: 5432 from the app SG only | **plus `0.0.0.0/0` on 5432**, described `claude-sandbox-access` |

A public endpoint alone would be survivable, and a wide security-group rule on a
private instance would be survivable. Both at once leaves the master password as
the only control on `sahana-erp-rds.cvpkcfi2aqhq.ap-south-1.rds.amazonaws.com:5432`.
The rule's description suggests it was added for temporary access and never
removed.

**Fixing it, lowest risk first** — revoking the SG rule alone closes the exposure
and needs no restart:

```bash
aws ec2 revoke-security-group-ingress --group-id sg-034eaf32afa24ce48 \
  --protocol tcp --port 5432 --cidr 0.0.0.0/0

# Then, in a window (this one DOES restart the instance):
aws rds modify-db-instance --db-instance-identifier sahana-erp-rds \
  --no-publicly-accessible --apply-immediately
```

Check first whether anything legitimately depends on the public endpoint —
`psql` from a laptop, a BI tool, or a teammate's script will stop working. The
app itself connects from inside the VPC and is unaffected.

## Other findings from the same sweep

- **The app uses static IAM keys for S3.** `EC2-SSM-Role` carries only
  `AmazonSSMManagedInstanceCore` — no S3 permissions — so `AWS_ACCESS_KEY_ID` /
  `AWS_SECRET_ACCESS_KEY` for IAM user `roomanIAM` sit in `.env` on the box. The
  template's `AppRole` grants scoped S3 access on just this bucket so those
  long-lived keys can be deleted from disk.
- **S3 versioning is off.** 15 objects, ~50 MB of student photos and documents. An
  overwrite or delete is currently unrecoverable. Template defaults it on.
- **The root EBS volume is unencrypted** (8 GiB gp3). Encryption cannot be added
  in place — only a replacement volume gets it. Template defaults to encrypted.
- **SSH is open to `0.0.0.0/0` and `::/0`** on `launch-wizard-22`. The template
  requires an `AdminCidrIp` parameter with no default, so this cannot be
  reproduced by accident.
- **8 GiB root disk** on a host that stores uploads locally *and* is meant to run
  Docker images after the cutover. Worth watching.
- **`deploy-changes.sh` and the deploy notes are out of date on one point:** they
  warn that the public IP is not elastic and changes on stop/start. `3.111.103.4`
  **is** an Elastic IP now (`eipalloc-0eddfae9011f2827f`), associated with the
  instance. Targeting the hostname is still right, but the IP is stable.

## What this template deliberately does not contain

- **No VPC, subnets, or route tables.** Everything runs in the account's *default*
  VPC (`vpc-0239196a`) on default subnets. Modelling a purpose-built VPC here
  would describe infrastructure that does not exist. Reproducing this in a clean
  account means creating that networking first.
- **No DNS record.** `hub.rooman.com` cannot be managed here — Route53 in this
  account hosts only `rooman.net`. `rooman.com`'s DNS lives elsewhere, so the A
  record must be repointed by hand if the EIP ever changes.
- **No TLS certificate.** There is no ACM certificate for `hub.rooman.com` (ACM
  holds only `crm.rooman.com`, `startupvarsity.com`, `startupvarsity.rooman.net`).
  TLS is terminated by nginx on the instance, presumably via certbot.
- **No CloudWatch alarms, no AWS Backup plan, no load balancer.** None exist for
  this app today. RDS automated backups (7-day retention) are the only backup.
- **No app provisioning in `UserData`.** `deploy-aws.sh` installs Node 24, pm2 and
  nginx and is the tested path; duplicating it in `UserData` would create two
  definitions that drift apart.

## Deploying it

**This template will not apply cleanly to the live account as-is** — `sahana-erp-rds`
and `sahana-erp-s3-bucket` already exist, so a plain `create-stack` fails on name
conflicts. Three paths:

### 1. A fresh environment (staging) — works immediately

Change the identifiers and go. This is also how you get the disposable database
that `run_uat.js` and the Playwright suite need (see CUTOVER.md).

```bash
aws cloudformation deploy \
  --template-file infra/rooman-erp.cfn.yaml \
  --stack-name rooman-erp-staging \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
      AdminCidrIp=<your.ip>/32 \
      DbInstanceIdentifier=sahana-erp-rds-staging \
      S3BucketName=sahana-erp-s3-bucket-staging \
      DBMasterPassword=<password>
```

### 2. Adopt the live resources — `IMPORT` into a new stack

`aws cloudformation create-change-set --change-set-type IMPORT` brings existing
resources under management without recreating them. Import the four already in
`postgres` plus the four hand-made ones, matching each `LogicalResourceId` to its
physical ID from the table above.

Do the drift fixes **before** importing, not after — importing pins the template
as truth, and CloudFormation will otherwise happily keep the drifted values.
Note that importing resources out of the existing `postgres` stack means deleting
that stack with `--retain-resources` first; get that sequence right on a copy.

### 3. Extend the existing stack

Keep `postgres` and add only the EC2/SG/role/EIP resources to it via
`update-stack`. Least disruptive, but leaves the stack name misleadingly narrow.

**Whichever path:** `DeletionPolicy: Snapshot` on the RDS instance and
`DeletionPolicy: Retain` on the bucket are load-bearing. Do not remove them.

## Verification performed

- **`cfn-lint` — clean (exit 0).** It caught one thing `validate-template` did
  not: EC2 enforces a charset on security-group descriptions that excludes em
  dashes, and one had crept in. That would have failed at deploy time, not at
  validation time. Fixed.
- **`aws cloudformation validate-template` — passes**, reporting required
  capability `CAPABILITY_IAM`.
- YAML parses: 18 parameters, 10 resources, 9 outputs.
- Every resource ID, instance class, engine version, port, CIDR and policy ARN was
  read from the live account, not assumed.
- One `cfn-lint` rule is suppressed on purpose: **W1011** (prefer a dynamic
  Secrets Manager reference over a `NoEcho` parameter for the DB password). The
  reason is recorded in the template's `Metadata`. Adopting
  `ManageMasterUserPassword` is the right end state but requires the application
  to read its password from Secrets Manager rather than `.env` — a code change,
  not a template change.

`cfn-lint` now runs in CI on every branch — see the `infra` job in
[../.github/workflows/ci.yml](../.github/workflows/ci.yml). It needs no AWS
credentials. Adding `validate-template` too would be stronger but requires a
read-only CI role in the account first.
