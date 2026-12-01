
import "dotenv/config";

import {
  STSClient,
  GetCallerIdentityCommand,
  AssumeRoleCommand,
} from "@aws-sdk/client-sts";

import {
  EC2Client,
  DescribeRegionsCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  DescribeAddressesCommand,
} from "@aws-sdk/client-ec2";

import {
  RDSClient,
  DescribeDBInstancesCommand,
} from "@aws-sdk/client-rds";

import {
  S3Client,
  ListBucketsCommand,
} from "@aws-sdk/client-s3";

// --------------------------------------
// CONFIGURATION
// --------------------------------------

const stsRegion = "us-east-1";

const roleArn = process.env.AWS_ROLE_ARN || "";
const externalId = process.env.AWS_EXTERNAL_ID || "";

// --------------------------------------
// CREDENTIAL MAPPING
// --------------------------------------

const toCreds = (c) =>
  c
    ? {
        accessKeyId: c.AccessKeyId || c.accessKeyId,
        secretAccessKey: c.SecretAccessKey || c.secretAccessKey,
        sessionToken: c.SessionToken || c.sessionToken,
      }
    : undefined;

// --------------------------------------
// GET AWS IDENTITY
// --------------------------------------

async function getIdentity(credentials) {
  const sts = new STSClient({
    region: stsRegion,
    credentials: toCreds(credentials),
  });

  try {
    const res = await sts.send(
      new GetCallerIdentityCommand({})
    );

    console.log("Account:", res.Account);
    console.log("ARN:", res.Arn);

    return res;
  } finally {
    sts.destroy();
  }
}

// --------------------------------------
// ASSUME ROLE
// --------------------------------------

async function assumeRole() {
  const sts = new STSClient({
    region: stsRegion,
  });

  try {
    const res = await sts.send(
      new AssumeRoleCommand({
        RoleArn: roleArn,
        RoleSessionName: "cybrx-cloud-discovery",
        ExternalId: externalId || undefined,
      })
    );

    if (!res.Credentials) {
      throw new Error("Unable to obtain assumed role credentials");
    }

    return res.Credentials;
  } finally {
    sts.destroy();
  }
}

// --------------------------------------
// DISCOVER ENABLED AWS REGIONS
// --------------------------------------

async function discoverRegions(credentials) {
  const ec2 = new EC2Client({
    region: stsRegion,
    credentials: toCreds(credentials),
  });

  try {
    const res = await ec2.send(
      new DescribeRegionsCommand({
        AllRegions: false,
      })
    );

    const regions = (res.Regions || [])
      .map((r) => ({
        region: r.RegionName,
        optInStatus: r.OptInStatus,
      }))
      .filter(
        (r) =>
          r.region &&
          ["opt-in-not-required", "opted-in"].includes(
            r.optInStatus
          )
      );

    console.log("\nDiscovered AWS Regions:");
    console.log(JSON.stringify(regions, null, 2));

    return regions.map((r) => r.region);
  } finally {
    ec2.destroy();
  }
}

// --------------------------------------
// LIST EC2 INSTANCES
// --------------------------------------

async function listInstances(ec2, region) {
  const out = [];
  let token;

  do {
    const res = await ec2.send(
      new DescribeInstancesCommand({
        NextToken: token,
      })
    );

    for (const r of res.Reservations || []) {
      for (const i of r.Instances || []) {
        const tags = Object.fromEntries(
          (i.Tags || []).map((t) => [t.Key, t.Value])
        );

        out.push({
          resourceID: i.InstanceId,
          name: tags.Name || null,
          state: i.State?.Name || null,
          instanceType: i.InstanceType || null,
          privateIp: i.PrivateIpAddress || null,
          publicIp: i.PublicIpAddress || null,
          platform: i.Platform || null,
          platformDetails: i.PlatformDetails || null,
          launchTime: i.LaunchTime?.toISOString() || null,
          region,
          availabilityZone: i.Placement?.AvailabilityZone || null,
          vpcId: i.VpcId || null,
          subnetId: i.SubnetId || null,
          tags,
        });
      }
    }

    token = res.NextToken;
  } while (token);

  return out;
}

// --------------------------------------
// LIST EBS VOLUMES
// --------------------------------------

async function listVolumes(ec2, region) {
  const out = [];
  let token;

  do {
    const res = await ec2.send(
      new DescribeVolumesCommand({
        NextToken: token,
      })
    );

    for (const v of res.Volumes || []) {
      const tags = Object.fromEntries(
        (v.Tags || []).map((t) => [t.Key, t.Value])
      );

      out.push({
        resourceID: v.VolumeId,
        name: tags.Name || null,
        state: v.State || null,
        sizeGiB: v.Size || null,
        volumeType: v.VolumeType || null,
        encrypted: v.Encrypted ?? null,
        region,
        availabilityZone: v.AvailabilityZone || null,
        attachments: (v.Attachments || []).map((a) => ({
          instanceId: a.InstanceId,
          device: a.Device,
        })),
        tags,
      });
    }

    token = res.NextToken;
  } while (token);

  return out;
}

// --------------------------------------
// LIST ELASTIC IPs
// --------------------------------------

async function listElasticIPs(ec2, region) {
  const out = [];
  let token;

  do {
    const res = await ec2.send(
      new DescribeAddressesCommand({
        NextToken: token,
      })
    );

    for (const address of res.Addresses || []) {
      out.push({
        resourceID: address.AllocationId || address.PublicIp,
        allocationId: address.AllocationId || null,
        associationId: address.AssociationId || null,
        publicIp: address.PublicIp || null,
        domain: address.Domain || null,
        instanceId: address.InstanceId || null,
        networkInterfaceId: address.NetworkInterfaceId || null,
        networkInterfaceOwnerId:
          address.NetworkInterfaceOwnerId || null,
        privateIpAddress: address.PrivateIpAddress || null,
        networkBorderGroup: address.NetworkBorderGroup || null,
        region,
      });
    }

    token = res.NextToken;
  } while (token);

  return out;
}

// --------------------------------------
// LIST RDS INSTANCES
// --------------------------------------

async function listRDSInstances(rds, region) {
  const out = [];
  let marker;

  do {
    const res = await rds.send(
      new DescribeDBInstancesCommand({
        Marker: marker,
        MaxRecords: 100,
      })
    );

    for (const db of res.DBInstances || []) {
      out.push({
        resourceID: db.DBInstanceArn || db.DBInstanceIdentifier,
        dbInstanceIdentifier: db.DBInstanceIdentifier || null,
        dbInstanceArn: db.DBInstanceArn || null,
        engine: db.Engine || null,
        engineVersion: db.EngineVersion || null,
        status: db.DBInstanceStatus || null,
        instanceClass: db.DBInstanceClass || null,
        endpoint: db.Endpoint?.Address || null,
        port: db.Endpoint?.Port || null,
        availabilityZone: db.AvailabilityZone || null,
        multiAZ: db.MultiAZ ?? false,
        storageType: db.StorageType || null,
        allocatedStorage: db.AllocatedStorage || null,
        encrypted: db.StorageEncrypted ?? false,
        publiclyAccessible: db.PubliclyAccessible ?? false,
        vpcId: db.DBSubnetGroup?.VpcId || null,
        region,
      });
    }

    marker = res.Marker;
  } while (marker);

  return out;
}

// --------------------------------------
// LIST S3 BUCKETS
// --------------------------------------

async function listBuckets(credentials) {
  const s3 = new S3Client({
    region: stsRegion,
    credentials: toCreds(credentials),
  });

  const out = [];
  let token;

  try {
    do {
      const res = await s3.send(
        new ListBucketsCommand({
          ContinuationToken: token,
        })
      );

      for (const b of res.Buckets || []) {
        out.push({
          resourceID: b.Name,
          name: b.Name,
          creationDate: b.CreationDate?.toISOString() || null,
        });
      }

      token = res.ContinuationToken;
    } while (token);

    return out;
  } finally {
    s3.destroy();
  }
}

// --------------------------------------
// MAIN DISCOVERY
// --------------------------------------

async function main() {
  console.log("\n==================================");
  console.log("CYBRX AWS CLOUD DISCOVERY");
  console.log("==================================");

  // 1. Get base AWS identity

  const baseIdentity = await getIdentity();

  console.log("\nBase Account:", baseIdentity.Account);

  // 2. Assume customer role if configured

  let credentials;

  if (roleArn) {
    credentials = await assumeRole();

    console.log("\nAssumed Role:", roleArn);

    console.log(
      "Expires:",
      credentials.Expiration?.toISOString()
    );
  }

  // 3. Verify active AWS identity

  const activeIdentity = await getIdentity(credentials);

  console.log("\nActive Account:", activeIdentity.Account);

  // 4. Discover enabled regions

  const regions = await discoverRegions(credentials);

  if (!regions.length) {
    throw new Error("No enabled AWS regions found");
  }

  console.log("\nTotal Regions:", regions.length);

  // 5. Result collections

  const instances = [];
  const volumes = [];
  const elasticIPs = [];
  const rdsInstances = [];
  const buckets = [];

  const regionResults = [];

  // 6. Scan all enabled AWS regions

  for (const region of regions) {
    console.log("\n==================================");
    console.log("Scanning Region:", region);
    console.log("==================================");

    const ec2 = new EC2Client({
      region,
      credentials: toCreds(credentials),
    });

    const rds = new RDSClient({
      region,
      credentials: toCreds(credentials),
    });

    const result = {
      region,
      instances: 0,
      volumes: 0,
      elasticIPs: 0,
      rdsInstances: 0,
      status: "SUCCESS",
      errors: [],
    };

    try {
      // EC2 INSTANCES

      const found = await listInstances(ec2, region);

      instances.push(...found);
      result.instances = found.length;

      console.log(
        `${region}: ${found.length} EC2 instance(s)`
      );
    } catch (err) {
      result.status = "PARTIAL";

      result.errors.push({
        service: "EC2",
        error: err.name,
        message: err.message,
      });

      console.error(
        `${region}: EC2 failed: ${err.name}: ${err.message}`
      );
    }

    try {
      // EBS VOLUMES

      const found = await listVolumes(ec2, region);

      volumes.push(...found);
      result.volumes = found.length;

      console.log(
        `${region}: ${found.length} EBS volume(s)`
      );
    } catch (err) {
      result.status = "PARTIAL";

      result.errors.push({
        service: "EBS",
        error: err.name,
        message: err.message,
      });

      console.error(
        `${region}: EBS failed: ${err.name}: ${err.message}`
      );
    }

    try {
      // ELASTIC IPs

      const found = await listElasticIPs(ec2, region);

      elasticIPs.push(...found);
      result.elasticIPs = found.length;

      console.log(
        `${region}: ${found.length} Elastic IP(s)`
      );
    } catch (err) {
      result.status = "PARTIAL";

      result.errors.push({
        service: "ELASTIC_IP",
        error: err.name,
        message: err.message,
      });

      console.error(
        `${region}: Elastic IP failed: ${err.name}: ${err.message}`
      );
    }

    try {
      // RDS INSTANCES

      const found = await listRDSInstances(rds, region);

      rdsInstances.push(...found);
      result.rdsInstances = found.length;

      console.log(
        `${region}: ${found.length} RDS instance(s)`
      );
    } catch (err) {
      result.status = "PARTIAL";

      result.errors.push({
        service: "RDS",
        error: err.name,
        message: err.message,
      });

      console.error(
        `${region}: RDS failed: ${err.name}: ${err.message}`
      );
    }

    // Save region result

    regionResults.push(result);

    // Close regional clients

    ec2.destroy();
    rds.destroy();
  }

  // 7. Discover S3 buckets once per account

  try {
    const found = await listBuckets(credentials);

    buckets.push(...found);

    console.log(
      `\nS3: ${buckets.length} bucket(s)`
    );
  } catch (err) {
    console.error(
      `S3 failed: ${err.name}: ${err.message}`
    );
  }

  // 8. Final summary

  const summary = {
    accountId: activeIdentity.Account,
    accountArn: activeIdentity.Arn,

    totalRegions: regions.length,
    scannedRegions: regions,

    totalInstances: instances.length,
    totalVolumes: volumes.length,
    totalElasticIPs: elasticIPs.length,
    totalRDSInstances: rdsInstances.length,
    totalBuckets: buckets.length,

    regionsWithErrors: regionResults.filter(
      (r) => r.status === "PARTIAL"
    ).length,
  };

  console.log("\n==================================");
  console.log("DISCOVERY SUMMARY");
  console.log("==================================");

  console.log(JSON.stringify(summary, null, 2));

  console.log("\nREGION RESULTS:");
  console.log(JSON.stringify(regionResults, null, 2));

  console.log("\nELASTIC IPs:");
  console.log(JSON.stringify(elasticIPs, null, 2));

  console.log("\nRDS INSTANCES:");
  console.log(JSON.stringify(rdsInstances, null, 2));

  console.log("\nEC2 INSTANCES:");
  console.log(JSON.stringify(instances, null, 2));

  console.log("\nEBS VOLUMES:");
  console.log(JSON.stringify(volumes, null, 2));

  console.log("\nS3 BUCKETS:");
  console.log(JSON.stringify(buckets, null, 2));

  // 9. Structured response

  return {
    summary,
    regionResults,
    instances,
    volumes,
    elasticIPs,
    rdsInstances,
    buckets,
  };
}

// --------------------------------------
// RUN DISCOVERY
// --------------------------------------

main().catch((err) => {
  console.error(
    `FATAL: ${err.name}: ${err.message}`
  );

  process.exitCode = 1;
});
