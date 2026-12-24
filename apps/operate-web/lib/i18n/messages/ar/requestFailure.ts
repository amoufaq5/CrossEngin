import type { TranslationOf } from "../../index";
import type { requestFailure as en } from "../en/requestFailure";

export const requestFailure: TranslationOf<typeof en> = {
  "requestFailure.apiAnsweredButBodyPage":
    "ردّت الواجهة البرمجية لكن بمحتوى لم تستطع هذه الصفحة قراءته ({v0}). أعد تحميل الصفحة، وإن استمر ذلك فقد تكون اللوحة والواجهة البرمجية بإصدارين مختلفين.",
  "requestFailure.deploymentDoesNotServe": "هذا النشر لا يقدّم هذه الخدمة.",
  "requestFailure.operateServerRunning": "{v0}. هل خادم operate-server يعمل؟",
  "requestFailure.yourRoleDoesNotGrant": "دورك لا يمنح هذه الصلاحية ({v0}).",
};
