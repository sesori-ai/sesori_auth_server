import { FirebaseInstallationsError, getInstallations } from "firebase-admin/installations";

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
}
