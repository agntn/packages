import { ArchManager } from "../core/arch-manager.ts";

// Same database as pacman; its `-Qu` also covers the AUR and `-Syu` upgrades both.
export class Paru extends ArchManager {
  static readonly key = "paru" as const;
  static readonly ecosystem = "alpm" as const;
  static readonly scopes = ["system"] as const;
}
