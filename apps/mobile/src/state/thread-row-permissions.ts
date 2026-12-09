export interface ThreadRowPermissions {
  readonly canOperateThread: boolean;
  readonly triageOnly: boolean;
  readonly canShareWithGuest: boolean;
}

export const DEFAULT_THREAD_ROW_PERMISSIONS: ThreadRowPermissions = {
  canOperateThread: false,
  triageOnly: true,
  canShareWithGuest: false,
};
