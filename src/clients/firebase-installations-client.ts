import { getApp } from "firebase-admin/app";
import { FirebaseInstallationsError, getInstallations } from "firebase-admin/installations";
import { z } from "zod";
import { safeErrorType } from "../lib/errors.js";

const DELETE_PERMISSION = "firebaseinstallations.instances.delete";
const PERMISSION_CHECK_TIMEOUT_MS = 10_000;
const heldPermissionsSchema = z.object({ permissions: z.array(z.string()).optional() });

export enum PushInstallationDeletion {
  /** Firebase deleted it now, or had deleted it before. */
  Deleted = "deleted",
  /** Unknown to Firebase, or hidden from a caller without the permission: on its own no proof that it is gone. */
  NotFound = "not_found",
}

/** Deletes Firebase installation ids, which push notifications are delivered to; tests substitute a fake. */
export interface PushInstallationDeleter {
  /** An error may name the id, so log only its type. */
  delete(args: { installationId: string }): Promise<PushInstallationDeletion>;
}

/** Needs the permission `firebaseinstallations.instances.delete` for the server's service account. */
export class FirebaseInstallationsClient implements PushInstallationDeleter {
  async delete(args: { installationId: string }): Promise<PushInstallationDeletion> {
    try {
      await getInstallations().deleteInstallation(args.installationId);
      return PushInstallationDeletion.Deleted;
    } catch (error) {
      const status = error instanceof FirebaseInstallationsError ? error.httpResponse?.status : undefined;
      if (status === 409) {
        return PushInstallationDeletion.Deleted;
      }
      if (status === 404) {
        return PushInstallationDeletion.NotFound;
      }
      throw error;
    }
  }

  /** Asks Google with the server's own sign-in, and logs only the answer. Never throws, so a start can't fail on it. */
  async logDeletePermission(args: { projectId: string }): Promise<void> {
    let answer = "unknown";
    let errorType: string | undefined;
    try {
      const token = await getApp().options.credential?.getAccessToken();
      if (!token) {
        throw new Error("No Firebase credential");
      }
      const response = await fetch(
        `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(args.projectId)}:testIamPermissions`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token.access_token}`, "content-type": "application/json" },
          body: JSON.stringify({ permissions: [DELETE_PERMISSION] }),
          signal: AbortSignal.timeout(PERMISSION_CHECK_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        errorType = `HTTP ${response.status}`;
      } else {
        const { permissions = [] } = heldPermissionsSchema.parse(await response.json());
        answer = permissions.includes(DELETE_PERMISSION) ? "yes" : "no";
      }
    } catch (error) {
      errorType = safeErrorType({ error });
    }
    console.log(`May delete push ids: ${answer}`, ...(errorType ? [{ errorType }] : []));
  }
}
