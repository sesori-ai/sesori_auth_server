import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { BadRequestError, UnauthenticatedError } from "../lib/errors.js";
import type { ClientIpRequest } from "../lib/client-ip.js";
import { buildAccountRateLimitKey } from "../middleware/account-rate-limit-key.js";
import { submitIssueReportBodySchema } from "../models/issue-report.js";
import type { IssueReportService } from "../services/issue-report-service.js";
import type { TokenService } from "../services/token-service.js";

function getUserId(request: FastifyRequest): string {
  if (!request.user) {
    throw new UnauthenticatedError();
  }

  return request.user.userId;
}

// Every accepted report inserts a document and opens a GitHub issue, so this
// bounds both per account. Real use is a handful of reports.
const ISSUE_REPORT_WRITE_MAX_PER_HOUR = 10;

export type IssueReportRouteOptions = {
  issueReportService: IssueReportService;
  tokenService: TokenService;
  resolveClientIp: (request: ClientIpRequest) => string;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

export const issueReportRoutes: FastifyPluginAsync<IssueReportRouteOptions> = async (fastify, opts) => {
  const { issueReportService, tokenService, resolveClientIp, requireAuth } = opts;

  const issueReportWriteRateLimit = {
    max: ISSUE_REPORT_WRITE_MAX_PER_HOUR,
    timeWindow: "1 hour",
    keyGenerator: buildAccountRateLimitKey(tokenService, resolveClientIp),
  };

  // The report is never logged: it may hold pasted code or secrets. A 400 logs
  // only the zod issues, which carry paths and limits but not the input.
  fastify.post<{ Body: unknown; Reply: { ok: true; duplicate: boolean } }>(
    "/issue-reports",
    { preHandler: requireAuth, config: { rateLimit: issueReportWriteRateLimit } },
    async (request, reply) => {
      const bodyResult = submitIssueReportBodySchema.safeParse(request.body);
      if (!bodyResult.success) {
        throw new BadRequestError({
          debugMessage: "Invalid issue report payload",
          nestedError: bodyResult.error.issues,
        });
      }

      const { duplicate } = await issueReportService.submit({ userId: getUserId(request), report: bodyResult.data });
      reply.status(duplicate ? 200 : 201);
      return { ok: true, duplicate };
    },
  );
};
