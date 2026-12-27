export const INTAKE_DESTINATION_ROWS = [
  {
    id: 'overview',
    label: '工作台',
    blurb: '当前有权处理的资料和待办',
    group: '经营总览',
    audience: 'staff',
    keepAlive: false,
  },
  {
    id: 'wording',
    label: '内容库',
    blurb: '当前可用话术目录',
    group: '话术运营',
    audience: 'everyone',
    keepAlive: true,
  },
  {
    id: 'sop',
    label: 'SOP',
    blurb: '学习与执行操作流程',
    group: '话术运营',
    audience: 'everyone',
    keepAlive: false,
  },
  {
    id: 'materials',
    label: '资料审核',
    blurb: '上传、确认来源、发布',
    group: '治理与架构',
    audience: 'staff',
    keepAlive: true,
  },
  {
    id: 'settings',
    label: '设置',
    blurb: '权限与账号',
    group: '治理与架构',
    audience: 'settings',
    keepAlive: true,
  },
] as const satisfies readonly {
  readonly id: string;
  readonly label: string;
  readonly blurb: string;
  readonly group: '经营总览' | '话术运营' | '治理与架构';
  readonly audience: 'everyone' | 'staff' | 'settings';
  readonly keepAlive: boolean;
}[];

type RowId<Row> = Row extends { readonly id: infer Id extends string } ? Id : never;

type AssertUniqueIds<
  Rows extends readonly { readonly id: string }[],
  Seen extends string = never,
> = Rows extends readonly [infer Head, ...infer Tail]
  ? RowId<Head> extends Seen
    ? never
    : Tail extends readonly { readonly id: string }[]
      ? AssertUniqueIds<Tail, Seen | RowId<Head>>
      : true
  : true;

const _intakeDestinationIdsAreUnique: AssertUniqueIds<typeof INTAKE_DESTINATION_ROWS> = true;

export type IntakeDestinationRow = (typeof INTAKE_DESTINATION_ROWS)[number];
export type IntakeDestination = IntakeDestinationRow['id'];
export type IntakeDestinationGroup = IntakeDestinationRow['group'];

export function visibleIntakeDestinations({ staffAccess, settingsOpen }: {
  staffAccess: boolean;
  settingsOpen: boolean;
}): readonly IntakeDestinationRow[] {
  return INTAKE_DESTINATION_ROWS.filter((row) => (
    row.audience === 'everyone' || (row.audience === 'staff' ? staffAccess : settingsOpen)
  ));
}
