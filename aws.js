
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";

import {
  STSClient,
  GetCallerIdentityCommand,
  AssumeRoleCommand
} from "@aws-sdk/client-sts";

import {
  EC2Client,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  DescribeInstanceTypesCommand,
  DescribeInstanceStatusCommand,
  DescribeNetworkInterfacesCommand,
  DescribeSecurityGroupsCommand,
  DescribeSubnetsCommand,
  DescribeVpcsCommand,
  DescribeImagesCommand,
  DescribeAddressesCommand
} from "@aws-sdk/client-ec2";

import {
  S3Client,
  ListBucketsCommand
} from "@aws-sdk/client-s3";

import {
  SSMClient,
  DescribeInstanceInformationCommand,
  ListInventoryEntriesCommand
} from "@aws-sdk/client-ssm";

// ================= CONFIG =================

const primaryRegion = process.env.AWS_REGION || "ap-south-1";

const regions = [
  ...new Set(
    (process.env.AWS_REGIONS || primaryRegion)
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean)
  )
];

const roleArn = process.env.AWS_ROLE_ARN || "";
const externalId = process.env.AWS_EXTERNAL_ID || "";

const includeSSMInventory =
  process.env.AWS_INCLUDE_SSM_INVENTORY === "true";

const outputDir = process.env.AWS_OUTPUT_DIR || "raw";

// ================= HELPERS =================

const tagsObject = (tags) =>
  Object.fromEntries(
    (tags || [])
      .filter((t) => t.Key)
      .map((t) => [t.Key, t.Value])
  );

const idSet = (items, prop) => [
  ...new Set(items.map((x) => x?.[prop]).filter(Boolean))
];

const chunks = (items, size) =>
  Array.from(
    { length: Math.ceil(items.length / size) },
    (_, i) => items.slice(i * size, (i + 1) * size)
  );

function cleaned(data) {
  return JSON.parse(
    JSON.stringify(data, (key, value) =>
      key === "$metadata" ? undefined : value
    )
  );
}

function failure(err) {
  return {
    name: err.name || "Error",
    message: err.message || String(err)
  };
}

async function capture(errors, region, operation, fn, fallback) {
  try {
    return await fn();
  } catch (err) {
    const error = {
      region,
      operation,
      ...failure(err)
    };

    errors.push(error);

    console.error(
      `[${region}] ${operation}: ${error.name}: ${error.message}`
    );

    return fallback;
  }
}

// ================= PAGINATION =================

async function paginate(client, Command, arrayKey, params = {}) {
  const out = [];
  let nextToken;

  do {
    const response = await client.send(
      new Command({
        ...params,
        ...(nextToken ? { NextToken: nextToken } : {})
      })
    );

    out.push(...(response[arrayKey] || []));
    nextToken = response.NextToken;
  } while (nextToken);

  return out;
}

// ================= AWS AUTH =================

async function getCredentials() {
  const sts = new STSClient({ region: primaryRegion });

  const base = await sts.send(
    new GetCallerIdentityCommand({})
  );

  if (!roleArn) {
    return {
      base,
      active: base,
      credentials: undefined
    };
  }

  const assumed = await sts.send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: "cybrx-inventory",
      ...(externalId ? { ExternalId: externalId } : {})
    })
  );

  if (
    !assumed.Credentials?.AccessKeyId ||
    !assumed.Credentials?.SecretAccessKey
  ) {
    throw new Error("STS AssumeRole returned no usable credentials");
  }

  const credentials = {
    accessKeyId: assumed.Credentials.AccessKeyId,
    secretAccessKey: assumed.Credentials.SecretAccessKey,
    sessionToken: assumed.Credentials.SessionToken
  };

  const active = await new STSClient({
    region: primaryRegion,
    credentials
  }).send(new GetCallerIdentityCommand({}));

  return { base, active, credentials };
}

// ================= INSTANCE TYPES =================

async function getInstanceTypes(ec2, types, errors, region) {
  const results = [];

  for (const batch of chunks(types, 50)) {
    const found = await capture(
      errors,
      region,
      "DescribeInstanceTypes",
      () =>
        paginate(
          ec2,
          DescribeInstanceTypesCommand,
          "InstanceTypes",
          { InstanceTypes: batch }
        ),
      []
    );

    results.push(...found);
  }

  return results;
}

// ================= AMI IMAGES =================

async function getImages(ec2, ids, errors, region) {
  const results = [];

  for (const batch of chunks(ids, 50)) {
    try {
      const response = await ec2.send(
        new DescribeImagesCommand({ ImageIds: batch })
      );

      results.push(...(response.Images || []));
    } catch (err) {
      errors.push({
        region,
        operation: "DescribeImages(batch)",
        ...failure(err)
      });

      for (const imageId of batch) {
        const single = await capture(
          errors,
          region,
          `DescribeImages(${imageId})`,
          () =>
            ec2.send(
              new DescribeImagesCommand({
                ImageIds: [imageId]
              })
            ),
          { Images: [] }
        );

        results.push(...(single.Images || []));
      }
    }
  }

  return results;
}

// ================= SYSTEMS MANAGER =================

async function getSSM(ssm, instances, errors, region) {
  const info = await capture(
    errors,
    region,
    "DescribeInstanceInformation",
    () =>
      paginate(
        ssm,
        DescribeInstanceInformationCommand,
        "InstanceInformationList"
      ),
    []
  );

  const instanceIds = new Set(
    instances.map((x) => x.InstanceId)
  );

  const relevant = info.filter((x) =>
    instanceIds.has(x.InstanceId)
  );

  const inventory = {};

  if (includeSSMInventory) {
    const inventoryTypes = [
      "AWS:InstanceInformation",
      "AWS:InstanceDetailedInformation",
      "AWS:Application",
      "AWS:Network",
      "AWS:Service",
      "AWS:WindowsUpdate",
      "AWS:WindowsRole",
      "AWS:AWSComponent"
    ];

    for (const managed of relevant) {
      inventory[managed.InstanceId] = {};

      for (const typeName of inventoryTypes) {
        inventory[managed.InstanceId][typeName] =
          await capture(
            errors,
            region,
            `ListInventoryEntries(${managed.InstanceId},${typeName})`,
            () =>
              paginate(
                ssm,
                ListInventoryEntriesCommand,
                "Entries",
                {
                  InstanceId: managed.InstanceId,
                  TypeName: typeName
                }
              ),
            []
          );
      }
    }
  }

  return {
    information: relevant,
    inventory
  };
}

// ================= BUILD ASSET JSON =================

function makeInstanceDocument(instance, context) {
  const {
    region,
    accountId,
    types,
    statuses,
    images,
    volumes,
    interfaces,
    groups,
    subnets,
    vpcs,
    addresses,
    ssm
  } = context;

  const instanceId = instance.InstanceId;

  const attachedVolumeIds = (
    instance.BlockDeviceMappings || []
  )
    .map((b) => b.Ebs?.VolumeId)
    .filter(Boolean);

  const interfaceIds = (
    instance.NetworkInterfaces || []
  )
    .map((n) => n.NetworkInterfaceId)
    .filter(Boolean);

  const securityGroupIds = [
    ...new Set(
      [
        ...(instance.SecurityGroups || []).map(
          (g) => g.GroupId
        ),
        ...(instance.NetworkInterfaces || []).flatMap(
          (n) => (n.Groups || []).map((g) => g.GroupId)
        )
      ].filter(Boolean)
    )
  ];

  const spec = types.get(instance.InstanceType) || null;
  const tagMap = tagsObject(instance.Tags);

  return {
    resourceID: instanceId,

    resourceArn:
      `arn:aws:ec2:${region}:${accountId}:instance/${instanceId}`,

    assetName:
      tagMap.Name ||
      instance.PrivateDnsName ||
      instanceId,

    assetType: "Cloud Asset",
    cloudProvider: "AWS",

    accountId,
    region,

    availabilityZone:
      instance.Placement?.AvailabilityZone || null,

    state: instance.State?.Name || null,

    launchTime: instance.LaunchTime || null,

    tags: tagMap,

    // =============== COMPUTE ===============

    compute: {
      instanceType: instance.InstanceType || null,

      architecture: instance.Architecture || null,

      cpuOptions: instance.CpuOptions || null,

      vcpus: spec?.VCpuInfo?.DefaultVCpus ?? null,

      cores:
        instance.CpuOptions?.CoreCount ??
        spec?.VCpuInfo?.DefaultCores ??
        null,

      threadsPerCore:
        instance.CpuOptions?.ThreadsPerCore ??
        spec?.VCpuInfo?.DefaultThreadsPerCore ??
        null,

      memoryMiB:
        spec?.MemoryInfo?.SizeInMiB ?? null,

      memoryGiB:
        spec?.MemoryInfo?.SizeInMiB != null
          ? spec.MemoryInfo.SizeInMiB / 1024
          : null,

      hypervisor: instance.Hypervisor || null,

      virtualizationType:
        instance.VirtualizationType || null,

      instanceTypeSpecification: spec
    },

    // =============== OPERATING SYSTEM ===============

    operatingSystem: {
      platform: instance.Platform || null,

      platformDetails:
        instance.PlatformDetails || null,

      imageId: instance.ImageId || null,

      image: images.get(instance.ImageId) || null,

      ssmPlatformName:
        ssm.information?.PlatformName || null,

      ssmPlatformVersion:
        ssm.information?.PlatformVersion || null,

      ssmPlatformType:
        ssm.information?.PlatformType || null
    },

    // =============== NETWORKING ===============

    networking: {
      vpcId: instance.VpcId || null,

      subnetId: instance.SubnetId || null,

      privateIpAddress:
        instance.PrivateIpAddress || null,

      publicIpAddress:
        instance.PublicIpAddress || null,

      privateDnsName:
        instance.PrivateDnsName || null,

      publicDnsName:
        instance.PublicDnsName || null,

      ipv6Addresses:
        instance.Ipv6Address
          ? [instance.Ipv6Address]
          : [],

      networkInterfaces: interfaceIds
        .map((id) => interfaces.get(id))
        .filter(Boolean),

      elasticIps: addresses.filter(
        (a) =>
          a.InstanceId === instanceId ||
          interfaceIds.includes(a.NetworkInterfaceId)
      ),

      subnet: subnets.get(instance.SubnetId) || null,

      vpc: vpcs.get(instance.VpcId) || null
    },

    // =============== STORAGE ===============

    storage: {
      blockDeviceMappings:
        instance.BlockDeviceMappings || [],

      ebsVolumes: attachedVolumeIds
        .map((id) => volumes.get(id))
        .filter(Boolean),

      instanceStorageSupport:
        spec?.InstanceStorageSupported ?? null,

      instanceStorageInfo:
        spec?.InstanceStorageInfo || null
    },

    // =============== SECURITY ===============

    security: {
      securityGroups: securityGroupIds
        .map((id) => groups.get(id))
        .filter(Boolean),

      iamInstanceProfile:
        instance.IamInstanceProfile || null,

      metadataOptions:
        instance.MetadataOptions || null,

      enclaveOptions:
        instance.EnclaveOptions || null,

      bootMode: instance.BootMode || null,

      currentInstanceBootMode:
        instance.CurrentInstanceBootMode || null
    },

    // =============== HEALTH ===============

    health: statuses.get(instanceId) || null,

    // =============== SYSTEMS MANAGER ===============

    systemsManager: {
      managed: !!ssm.information,

      instanceInformation:
        ssm.information || null,

      inventory: ssm.inventory || {}
    },

    // Preserve all original EC2 properties
    awsRawInstance: instance
  };
}

// ================= SCAN AWS REGION =================

async function scanRegion(region, accountId, credentials, errors) {
  const ec2 = new EC2Client({ region, credentials });
  const ssm = new SSMClient({ region, credentials });

  const reservations = await capture(
    errors,
    region,
    "DescribeInstances",
    () =>
      paginate(
        ec2,
        DescribeInstancesCommand,
        "Reservations",
        { MaxResults: 100 }
      ),
    []
  );

  const instances = reservations.flatMap(
    (r) => r.Instances || []
  );

  const volumes = await capture(
    errors,
    region,
    "DescribeVolumes",
    () =>
      paginate(
        ec2,
        DescribeVolumesCommand,
        "Volumes",
        { MaxResults: 500 }
      ),
    []
  );

  const networkInterfaces = await capture(
    errors,
    region,
    "DescribeNetworkInterfaces",
    () =>
      paginate(
        ec2,
        DescribeNetworkInterfacesCommand,
        "NetworkInterfaces",
        { MaxResults: 500 }
      ),
    []
  );

  const securityGroups = await capture(
    errors,
    region,
    "DescribeSecurityGroups",
    () =>
      paginate(
        ec2,
        DescribeSecurityGroupsCommand,
        "SecurityGroups"
      ),
    []
  );

  const subnets = await capture(
    errors,
    region,
    "DescribeSubnets",
    () =>
      paginate(
        ec2,
        DescribeSubnetsCommand,
        "Subnets"
      ),
    []
  );

  const vpcs = await capture(
    errors,
    region,
    "DescribeVpcs",
    () =>
      paginate(
        ec2,
        DescribeVpcsCommand,
        "Vpcs"
      ),
    []
  );

  const elasticIps = await capture(
    errors,
    region,
    "DescribeAddresses",
    () =>
      ec2.send(new DescribeAddressesCommand({})),
    { Addresses: [] }
  );

  const instanceStatuses = await capture(
    errors,
    region,
    "DescribeInstanceStatus",
    () =>
      paginate(
        ec2,
        DescribeInstanceStatusCommand,
        "InstanceStatuses",
        { IncludeAllInstances: true }
      ),
    []
  );

  const instanceTypes = await getInstanceTypes(
    ec2,
    idSet(instances, "InstanceType"),
    errors,
    region
  );

  const images = await getImages(
    ec2,
    idSet(instances, "ImageId"),
    errors,
    region
  );

  const ssmData = await getSSM(
    ssm,
    instances,
    errors,
    region
  );

  const index = (items, key) =>
    new Map(
      items
        .filter((item) => item?.[key])
        .map((item) => [item[key], item])
    );

  const context = {
    region,
    accountId,

    types: index(instanceTypes, "InstanceType"),

    statuses: index(
      instanceStatuses,
      "InstanceId"
    ),

    images: index(images, "ImageId"),

    volumes: index(volumes, "VolumeId"),

    interfaces: index(
      networkInterfaces,
      "NetworkInterfaceId"
    ),

    groups: index(securityGroups, "GroupId"),

    subnets: index(subnets, "SubnetId"),

    vpcs: index(vpcs, "VpcId"),

    addresses: elasticIps.Addresses || []
  };

  const managedMap = index(
    ssmData.information,
    "InstanceId"
  );

  const detailedInstances = instances.map(
    (instance) =>
      makeInstanceDocument(instance, {
        ...context,

        ssm: {
          information:
            managedMap.get(instance.InstanceId),

          inventory:
            ssmData.inventory[instance.InstanceId]
        }
      })
  );

  console.log(
    `${region}: ${instances.length} EC2 instances, ` +
    `${volumes.length} EBS volumes, ` +
    `${networkInterfaces.length} ENIs`
  );

  return {
    instances: detailedInstances,

    raw: {
      reservations,
      volumes,
      networkInterfaces,
      securityGroups,
      subnets,
      vpcs,

      elasticIps: elasticIps.Addresses || [],

      instanceStatuses,
      instanceTypes,
      images,

      systemsManager: ssmData
    }
  };
}

// ================= MAIN =================

async function main() {
  const {
    base,
    active,
    credentials
  } = await getCredentials();

  const accountId = active.Account;
  const errors = [];

  const collectedAt = new Date().toISOString();

  const report = {
    collectedAt,

    account: {
      accountId,
      identityArn: active.Arn,
      baseIdentityArn: base.Arn,
      assumedRoleArn: roleArn || null
    },

    regions,

    instances: [],

    rawByRegion: {},

    s3Buckets: [],

    errors
  };

  for (const region of regions) {
    const result = await capture(
      errors,
      region,
      "ScanRegion",
      () =>
        scanRegion(
          region,
          accountId,
          credentials,
          errors
        ),
      null
    );

    if (!result) continue;

    report.instances.push(...result.instances);

    report.rawByRegion[region] = result.raw;
  }

  // ================= S3 =================

  const s3 = new S3Client({
    region: primaryRegion,
    credentials
  });

  const s3Response = await capture(
    errors,
    primaryRegion,
    "ListBuckets",
    () =>
      s3.send(new ListBucketsCommand({})),
    { Buckets: [] }
  );

  report.s3Buckets = s3Response.Buckets || [];

  // ================= SUMMARY =================

  report.summary = {
    instances: report.instances.length,

    buckets: report.s3Buckets.length,

    regionsScanned: regions.length,

    errors: errors.length
  };

  // ================= SAVE JSON =================

  fs.mkdirSync(outputDir, { recursive: true });

  const stamp = collectedAt.replace(/[:.]/g, "-");

  const latest = path.join(
    outputDir,
    "aws-detailed-latest.json"
  );

  const snapshot = path.join(
    outputDir,
    `aws-detailed-${stamp}.json`
  );

  const json = JSON.stringify(
    cleaned(report),
    null,
    2
  );

  fs.writeFileSync(snapshot, json);
  fs.writeFileSync(latest, json);

  console.log("Saved:", latest);
  console.log("Snapshot:", snapshot);

  console.log(
    "Summary:",
    JSON.stringify(report.summary, null, 2)
  );

  if (errors.length) {
    console.warn(
      "Some AWS operations failed. See report.errors."
    );
  }
}

// ================= EXECUTE =================

main().catch((err) => {
  console.error("FATAL:", err);
  process.exitCode = 1;
});
