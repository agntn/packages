import { ArchManager } from "../core/arch-manager.ts";

export class Pacman extends ArchManager {
  static readonly key = "pacman" as const;
  static readonly ecosystem = "alpm" as const;
  static readonly scopes = ["system"] as const;
}
