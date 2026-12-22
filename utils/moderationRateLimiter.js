const ModerationRateLimit = require('../models/moderationRateLimits');
const GlobalStaffAction = require('../models/globalStaffActions');

const GLOBAL_STAFF_ACTION_LIMIT = 3;
const GLOBAL_STAFF_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const WINDOW_MS = 30 * 60 * 1000;
const MAX_EVENTS = 3;
const BLOCK_MS = 12 * 60 * 60 * 1000;
const COMMAND_COOLDOWN_MESSAGE = 'You have reached the cooldown for using this command too much. You are now on a 12 hour cooldown.';

async function getActiveRateLimit(guildId, moderatorId, action) {
  const key = { guildId, moderatorId, action };
  const record = await ModerationRateLimit.findOne(key).select('blockedUntil events').lean();
  const now = Date.now();

  if (record?.blockedUntil && new Date(record.blockedUntil).getTime() > now) {
    return true;
  }

  const cutoff = new Date(now - WINDOW_MS);
  const recentEvents = (record?.events || []).filter(
    event => new Date(event.createdAt).getTime() >= cutoff.getTime(),
  );

  // The first three staff actions are allowed. The next attempt activates the
  // cooldown before the requested action can be carried out.
  if (recentEvents.length >= MAX_EVENTS) {
    await ModerationRateLimit.updateOne(
      key,
      { $set: { blockedUntil: new Date(now + BLOCK_MS) } },
    );
    return true;
  }

  return false;
}

async function recordRateEvent({ guildId, moderatorId, action, type, targetId }) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  const key = { guildId, moderatorId, action };

  await ModerationRateLimit.updateOne(
    key,
    { $setOnInsert: key },
    { upsert: true },
  );
  await ModerationRateLimit.updateOne(
    key,
    {
      $pull: { events: { createdAt: { $lt: cutoff } } },
      $set: { updatedAt: now },
    },
  );
  await ModerationRateLimit.updateOne(
    key,
    {
      $push: {
        events: {
          $each: [{ type, targetId, createdAt: now }],
          $slice: -50,
        },
      },
    },
  );
}


async function getCommandCooldown(guildId, moderatorId, action) {
  const record = await ModerationRateLimit.findOne({ guildId, moderatorId, action })
    .select('blockedUntil')
    .lean();
  const blockedUntil = record?.blockedUntil ? new Date(record.blockedUntil) : null;
  return Boolean(blockedUntil && blockedUntil.getTime() > Date.now());
}

// Record a completed command action. The event history and cooldown live in
// MongoDB, so they survive process restarts and redeployments.
async function recordCommandAction({ guildId, moderatorId, action, targetId, distinctTargets = false }) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  const key = { guildId, moderatorId, action };

  await ModerationRateLimit.updateOne(
    key,
    { $setOnInsert: key },
    { upsert: true },
  );

  const record = await ModerationRateLimit.findOne(key).select('events blockedUntil');
  const existingBlock = record?.blockedUntil ? new Date(record.blockedUntil) : null;
  if (existingBlock && existingBlock.getTime() > now.getTime()) {
    return { cooldownStarted: false, active: true };
  }

  const recentEvents = (record?.events || []).filter(event =>
    new Date(event.createdAt).getTime() >= cutoff.getTime()
  );

  if (distinctTargets && recentEvents.some(event => event.targetId === targetId)) {
    return { cooldownStarted: false, active: false };
  }

  recentEvents.push({ type: action, targetId: String(targetId), createdAt: now });
  const cooldownStarted = recentEvents.length >= MAX_EVENTS;
  const blockedUntil = cooldownStarted ? new Date(now.getTime() + BLOCK_MS) : null;

  await ModerationRateLimit.updateOne(
    key,
    {
      $set: {
        events: recentEvents.slice(-50),
        blockedUntil,
        updatedAt: now,
      },
    },
  );

  return { cooldownStarted, active: cooldownStarted };
}

async function getGlobalStaffCooldown(guildId) {
  const record = await GlobalStaffAction.findOne({ guildId }).select('blockedUntil count').lean();
  const now = Date.now();
  if (record?.blockedUntil && new Date(record.blockedUntil).getTime() > now) {
    return { active: true, blockedUntil: new Date(record.blockedUntil), count: record.count || 0 };
  }
  return { active: false, blockedUntil: null, count: record?.count || 0 };
}

// Atomically reserves one of the three shared daily actions. The third
// reservation starts the 24-hour cooldown for every user and both commands.
async function reserveGlobalStaffAction(guildId) {
  const now = new Date();
  try {
    await GlobalStaffAction.findOneAndUpdate(
      { guildId },
      { $setOnInsert: { guildId, count: 0, blockedUntil: null } },
      { upsert: true, new: true },
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
  }

  await GlobalStaffAction.updateOne(
    { guildId, blockedUntil: { $ne: null, $lte: now } },
    { $set: { count: 0, blockedUntil: null } },
  );

  const record = await GlobalStaffAction.findOneAndUpdate(
    {
      guildId,
      count: { $lt: GLOBAL_STAFF_ACTION_LIMIT },
      $or: [{ blockedUntil: null }, { blockedUntil: { $lte: now } }],
    },
    { $inc: { count: 1 } },
    { new: true },
  );

  if (!record) return { allowed: false };

  if (record.count >= GLOBAL_STAFF_ACTION_LIMIT) {
    const blockedUntil = new Date(now.getTime() + GLOBAL_STAFF_COOLDOWN_MS);
    await GlobalStaffAction.updateOne(
      { guildId, count: { $gte: GLOBAL_STAFF_ACTION_LIMIT } },
      { $set: { blockedUntil } },
    );
    return { allowed: true, blockedUntil };
  }

  return { allowed: true, blockedUntil: null };
}

// Undo a reservation if Discord rejects the role change, so failed actions
// do not consume the shared allowance.
async function releaseGlobalStaffAction(guildId) {
  const record = await GlobalStaffAction.findOneAndUpdate(
    { guildId, count: { $gt: 0 } },
    { $inc: { count: -1 } },
    { new: true },
  );
  if (record && record.count < GLOBAL_STAFF_ACTION_LIMIT) {
    await GlobalStaffAction.updateOne(
      { guildId, count: { $lt: GLOBAL_STAFF_ACTION_LIMIT } },
      { $set: { blockedUntil: null } },
    );
  }
}

module.exports = {
  getActiveRateLimit,
  recordRateEvent,
  getCommandCooldown,
  recordCommandAction,
  COMMAND_COOLDOWN_MESSAGE,
  getGlobalStaffCooldown,
  reserveGlobalStaffAction,
  releaseGlobalStaffAction,
};
