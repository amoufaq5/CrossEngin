import type { TranslationOf } from "../../index";
import type { home as en } from "../en/home";

export const home: TranslationOf<typeof en> = {
  "home.acrossAllDepartmentsOpenMy": "في جميع الإدارات، افتح صندوقي ←",
  "home.actions": " · {length} إجراءات",
  "home.canCreate": " · يمكن الإنشاء",
  "home.couldNotLoadSchema": "تعذّر تحميل المخطط: {error}",
  "home.departments": "الإدارات",
  "home.fields": "{length} حقول{v0}{v1}",
  "home.itemAwaitingYourAction": {
    one: "عنصر واحد بانتظار إجرائك",
    two: "عنصران بانتظار إجرائك",
    few: "{count} عناصر بانتظار إجرائك",
    other: "{count} عنصر بانتظار إجرائك",
    many: "{count} عنصرًا بانتظار إجرائك",
  },
  "home.loadingSchema": "جارٍ تحميل المخطط…",
  "home.manifestDrivenEnterpriseErpConsole": "لوحة تخطيط موارد المؤسسة القائمة على البيان",
  "home.quickCreate": "إنشاء سريع",
  "home.readOnly": " · للقراءة فقط",
  "home.welcome": "مرحبًا، {roleName}",
  "home.workflowsYouOwn": "سير العمل الذي تتولاه",
  "home.youCanCreate": "يمكنك إنشاء",
  "home.yourAreas": "مجالاتك",
  "home.yourDepartments": "إداراتك",
  "home.yourRoleHasNoAssigned": "لم تُسند مجالات لدورك بعد. تواصل مع المسؤول.",
  "home.yourWorkflows": "سير العمل الخاص بك",
  "home.yourWorkspaceDepartmentsAreasYou":
    "مساحة عملك · {length} إدارات · {length2} مجالات يمكنك الوصول إليها",
};
