/**
 * The services a {@link SandboxProviderCapabilities.selfAuthServicesOnly}
 * provider is handed: only those that authenticate every request themselves.
 *
 * Such a provider's URLs answer anyone, so a service that relies on the
 * provider to gate it must never reach it. Rather than have every consumer
 * call site filter, core wraps the provider once: create, refresh, and route
 * sync pass the provider the self-authenticating services alone, and hand
 * the rest back as given, unserved (no URL). A consumer keeps its full
 * service set, which provisioning reads ports from, and gets no public URL
 * for anything but amikad.
 */
import type { SandboxService } from "../../types";
import type {
  CreatedProviderSandbox,
  SandboxCapability,
  ServiceCapability,
} from "../provider";

/** `sandbox` whose create passes the provider its served services only. */
export function selfAuthOnlyCreate(
  sandbox: SandboxCapability,
): SandboxCapability {
  return {
    ...sandbox,
    async create(ctx, input) {
      const created = await sandbox.create(ctx, {
        ...input,
        services: input.services.filter(isServed),
      });
      return withUnserved(created, input.services);
    },
  };
}

/** `services` that never sees a service it would publish to anyone. */
export function selfAuthOnlyServices(
  services: ServiceCapability,
): ServiceCapability {
  return {
    async refreshUrls(providerSandboxId, all) {
      const refreshed = await services.refreshUrls(
        providerSandboxId,
        all.filter(isServed),
      );
      return { services: mergeUnserved(refreshed.services, all) };
    },
    syncRoutes: (providerSandboxId, desired) =>
      services.syncRoutes(providerSandboxId, desired.filter(isServed)),
  };
}

function isServed(service: SandboxService): boolean {
  return service.authenticatesItself === true;
}

function withUnserved(
  created: CreatedProviderSandbox,
  all: SandboxService[],
): CreatedProviderSandbox {
  return { ...created, services: mergeUnserved(created.services, all) };
}

/**
 * `all` with each served service as the provider returned it, matched by
 * name and port, and every other service with no URL.
 */
function mergeUnserved(
  served: SandboxService[],
  all: SandboxService[],
): SandboxService[] {
  const key = (s: SandboxService) => `${s.name}\0${s.containerPort}`;
  const byKey = new Map(served.map((s) => [key(s), s]));
  return all.map((service) => {
    const returned = isServed(service) ? byKey.get(key(service)) : undefined;
    return returned ?? { ...service, url: "" };
  });
}
