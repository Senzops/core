import { Request, Response, NextFunction, Router } from 'express';
import crypto from 'crypto';
import { McpApiKey, McpUsage } from '../../models/Mcp';
import { hashApiKey } from '../../utils/hashApiKey';
import { invalidateMcpKeyCache } from '../../middlewares/mcpAuth';

export const getMcpKeys = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = (req as any).ownerId;
    // `key`/`keyHash` are never selected (key is select:false; keyHash excluded
    // explicitly) — only the safe-to-display `prefix` is returned.
    const keys = await McpApiKey.find({ ownerId }).select('-__v -keyHash').sort({ createdAt: -1 }).lean();
    res.json({ keys });
  } catch (error) { next(error); }
};

export const createMcpKey = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = (req as any).ownerId;
    const { name } = req.body;
    if (!name || typeof name !== 'string') return res.status(400).json({ error: 'A valid integration name is required' });

    const rawKey = `sz_mcp_${crypto.randomBytes(24).toString('hex')}`;
    // Store only the hash + a display prefix; the raw key is returned once below
    // and is never recoverable thereafter.
    const newKey = await McpApiKey.create({
      ownerId,
      name,
      keyHash: hashApiKey(rawKey),
      prefix: rawKey.slice(0, 14),
      createdBy: (req as any).user.uid,
      status: 'active',
    });

    res.status(201).json({
      _id: newKey._id,
      name: newKey.name,
      key: rawKey,
      prefix: newKey.prefix,
      createdAt: newKey.createdAt,
    });
  } catch (error) { next(error); }
};

export const revokeMcpKey = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = (req as any).ownerId;
    const { id } = req.params;
    // Need keyHash (and any legacy plaintext) to evict the auth cache so the
    // revocation takes effect immediately rather than after the cache TTL.
    const key = await McpApiKey.findOneAndUpdate(
      { _id: id, ownerId },
      { status: 'revoked' },
      { new: true },
    ).select('+key');
    if (!key) return res.status(404).json({ error: 'Key not found' });

    if (key.keyHash) invalidateMcpKeyCache(key.keyHash);
    if (key.key) invalidateMcpKeyCache(hashApiKey(key.key));

    res.json({ success: true, message: 'Key successfully revoked' });
  } catch (error) { next(error); }
};

export const getMcpUsage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = (req as any).ownerId;
    const range = req.query.range as string || '7d';

    const startDate = new Date();
    if (range === '24h') startDate.setHours(startDate.getHours() - 24);
    else if (range === '7d') startDate.setDate(startDate.getDate() - 7);
    else if (range === '30d') startDate.setDate(startDate.getDate() - 30);
    else startDate.setDate(startDate.getDate() - 7);

    let dateFormat = "%Y-%m-%dT%H:00:00.000Z";
    if (range === '7d' || range === '30d') dateFormat = "%Y-%m-%d";

    const trendRaw = await McpUsage.aggregate([
      { $match: { ownerId, timestamp: { $gte: startDate } } },
      { $group: { _id: { $dateToString: { format: dateFormat, date: "$timestamp" } }, queries: { $sum: "$totalQueries" } } },
      { $sort: { "_id": 1 } }
    ]);

    const statsAgg = await McpUsage.aggregate([
      { $match: { ownerId, timestamp: { $gte: startDate } } },
      { $group: { _id: null, totalQueries: { $sum: "$totalQueries" } } }
    ]);

    const usages = await McpUsage.find({ ownerId, timestamp: { $gte: startDate } }).select('toolCalls').lean();
    const mergedToolCalls: Record<string, number> = {};
    usages.forEach(u => {
      if (u.toolCalls) {
        Object.entries(u.toolCalls).forEach(([tool, count]) => {
          mergedToolCalls[tool] = (mergedToolCalls[tool] || 0) + (count as number);
        });
      }
    });

    const trend = [];
    const now = new Date();
    let current = new Date(startDate);
    if (range === '24h') current.setMinutes(0, 0, 0);
    else current.setHours(0, 0, 0, 0);

    const dataMap = new Map(trendRaw.map((item: any) => [item._id, item]));

    while (current <= now) {
      let key = range === '24h' ? current.toISOString().slice(0, 13) + ":00:00.000Z" : current.toISOString().slice(0, 10);
      trend.push(dataMap.get(key) || { _id: key, queries: 0 });
      if (range === '24h') current.setHours(current.getHours() + 1);
      else current.setDate(current.getDate() + 1);
    }

    res.json({ totalQueries: statsAgg[0]?.totalQueries || 0, toolCalls: mergedToolCalls, trend });
  } catch (error) { next(error); }
};