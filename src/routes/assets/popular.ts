import { Router, Request, Response, NextFunction } from "express";
import { queryPopularAssets, toDisplayAmount } from "../../db";
import { parseOr400 } from "../../openapi/validation";
import { popularAssetsQuerySchema } from "../../openapi/schemas";
import { requestNetwork } from "../../middleware/network";
import { getCachedTokenDecimals } from "../../tokenCache";

export const VALID_WINDOWS = new Set(["1h", "24h", "7d"]);
export const VALID_SORT_BY = new Set(["transfers", "volume"]);

export function windowToDate(window: string): Date {
  const now = new Date();
  switch (window) {
    case "1h":
      return new Date(now.getTime() - 60 * 60 * 1000);
    case "24h":
      return new Date(now.getTime() - 24 * 60 * 60 * 1000);
    case "7d":
      return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    default:
      throw new Error(`Invalid window: "${window}". Must be one of: ${Array.from(VALID_WINDOWS).join(", ")}`);
  }
}

export function createPopularAssetsRouter(): Router {
  const router = Router();

  router.get(
    "/popular",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const rawWindow = req.query.window;
        if (rawWindow !== undefined && !VALID_WINDOWS.has(String(rawWindow))) {
          res.status(400).json({
            error: `window must be one of: ${Array.from(VALID_WINDOWS).join(", ")}`,
            code: "invalid_request",
          });
          return;
        }

        const rawBy = req.query.by;
        if (rawBy !== undefined && !VALID_SORT_BY.has(String(rawBy))) {
          res.status(400).json({
            error: `by must be one of: ${Array.from(VALID_SORT_BY).join(", ")}`,
            code: "invalid_request",
          });
          return;
        }

        const parsed = parseOr400(popularAssetsQuerySchema, req.query, res);
        if (!parsed) return;
        const { window, by, limit, offset } = parsed;

        const fromDate = windowToDate(window);
        const network = requestNetwork(req);
        const { total, assets } = await queryPopularAssets({
          network,
          fromDate,
          by,
          limit,
          offset,
        });

        res.json({
          window,
          by,
          limit,
          offset,
          total,
          assets: assets.map((a) => ({
            contractId: a.contractId,
            transferCount: Number(a.transferCount),
            volume: a.volume,
            displayVolume: toDisplayAmount(a.volume, getCachedTokenDecimals(a.contractId, network)),
          })),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
