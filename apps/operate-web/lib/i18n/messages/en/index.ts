import { account } from "./account";
import { accountCodePicker } from "./accountCodePicker";
import { adminAgents } from "./adminAgents";
import { adminBilling } from "./adminBilling";
import { adminSettings } from "./adminSettings";
import { agentRequests } from "./agentRequests";
import { aging } from "./aging";
import { bank } from "./bank";
import { bankStatements } from "./bankStatements";
import { billExtraction } from "./billExtraction";
import { boundedRead } from "./boundedRead";
import { changeSummary } from "./changeSummary";
import { columnChooser } from "./columnChooser";
import { code } from "./code";
import { common } from "./common";
import { design } from "./design";
import { designSummary } from "./designSummary";
import { diffView } from "./diffView";
import { displayPreferences } from "./displayPreferences";
import { entityList } from "./entityList";
import { entityRecord } from "./entityRecord";
import { financeSettings } from "./financeSettings";
import { format } from "./format";
import { home } from "./home";
import { importPage } from "./import";
import { inbox } from "./inbox";
import { incidents } from "./incidents";
import { industryPackPanel } from "./industryPackPanel";
import { industryPacks } from "./industryPacks";
import { layout } from "./layout";
import { login } from "./login";
import { notifications } from "./notifications";
import { notificationSettings } from "./notificationSettings";
import { webPush } from "./webPush";
import { phoneDevices } from "./phoneDevices";
import { oidcNotice } from "./oidcNotice";
import { ownIndustryPack } from "./ownIndustryPack";
import { platform } from "./platform";
import { platformAccessRequests } from "./platformAccessRequests";
import { platformDetail } from "./platformDetail";
import { platformIncidents } from "./platformIncidents";
import { platformIncidentsDetail } from "./platformIncidentsDetail";
import { platformNew } from "./platformNew";
import { platformReviews } from "./platformReviews";
import { platformUsers } from "./platformUsers";
import { platformUsersDetail } from "./platformUsersDetail";
import { readBillPanel } from "./readBillPanel";
import { recordQuery } from "./recordQuery";
import { recordQuestionBox } from "./recordQuestionBox";
import { recordSearch } from "./recordSearch";
import { referencePicker } from "./referencePicker";
import { refusalNotice } from "./refusalNotice";
import { reportsAging } from "./reportsAging";
import { reportsPeriodClose } from "./reportsPeriodClose";
import { reportsWht } from "./reportsWht";
import { requestAccess } from "./requestAccess";
import { requestFailure } from "./requestFailure";
import { review } from "./review";
import { reviews } from "./reviews";
import { revisionNotice } from "./revisionNotice";
import { roleWarnings } from "./roleWarnings";
import { schemaView } from "./schemaView";
import { session } from "./session";
import { setup } from "./setup";
import { shellBar } from "./shellBar";
import { sidebar } from "./sidebar";
import { subscriptionBanner } from "./subscriptionBanner";
import { unusualEntries } from "./unusualEntries";
import { moduleBilling } from "./moduleBilling";
import { einvoicing } from "./einvoicing";
import { einvoicePanel } from "./einvoicePanel";
import { pharma } from "./pharma";
import { trackTrace } from "./trackTrace";
import { integrations } from "./integrations";
import { pharmacovigilance } from "./pharmacovigilance";
import { teamChat } from "./teamChat";
import { crm } from "./crm";
import { recruiting } from "./recruiting";
import { payroll } from "./payroll";
import { careers } from "./careers";
import { adminScim } from "./adminScim";
import { adminMessageSender } from "./adminMessageSender";
import { adminPaymentGateway } from "./adminPaymentGateway";
import { subjectAccess } from "./subjectAccess";
import { bankFeeds } from "./bankFeeds";
import { reportBuilder } from "./reportBuilder";
import { reportSchedule } from "./reportSchedule";
import { adminSaml } from "./adminSaml";
import { receivedEinvoice } from "./receivedEinvoice";
import { fileUpload } from "./fileUpload";
import { deletionRequests } from "./deletionRequests";

export const EN = {
  ...pharma,
  ...trackTrace,
  ...integrations,
  ...pharmacovigilance,
  ...teamChat,
  ...crm,
  ...recruiting,
  ...payroll,
  ...careers,
  ...adminScim,
  ...adminMessageSender,
  ...adminPaymentGateway,
  ...subjectAccess,
  ...bankFeeds,
  ...reportBuilder,
  ...reportSchedule,
  ...adminSaml,
  ...receivedEinvoice,
  ...fileUpload,
  ...deletionRequests,
  ...einvoicePanel,
  ...einvoicing,
  ...moduleBilling,
  ...account,
  ...accountCodePicker,
  ...adminAgents,
  ...adminBilling,
  ...adminSettings,
  ...agentRequests,
  ...aging,
  ...bank,
  ...bankStatements,
  ...billExtraction,
  ...boundedRead,
  ...changeSummary,
  ...columnChooser,
  ...code,
  ...common,
  ...design,
  ...designSummary,
  ...diffView,
  ...displayPreferences,
  ...entityList,
  ...entityRecord,
  ...financeSettings,
  ...format,
  ...home,
  ...importPage,
  ...inbox,
  ...incidents,
  ...industryPackPanel,
  ...industryPacks,
  ...layout,
  ...login,
  ...notifications,
  ...notificationSettings,
  ...webPush,
  ...phoneDevices,
  ...oidcNotice,
  ...ownIndustryPack,
  ...platform,
  ...platformAccessRequests,
  ...platformDetail,
  ...platformIncidents,
  ...platformIncidentsDetail,
  ...platformNew,
  ...platformReviews,
  ...platformUsers,
  ...platformUsersDetail,
  ...readBillPanel,
  ...recordQuery,
  ...recordQuestionBox,
  ...recordSearch,
  ...referencePicker,
  ...refusalNotice,
  ...reportsAging,
  ...reportsPeriodClose,
  ...reportsWht,
  ...requestAccess,
  ...requestFailure,
  ...review,
  ...reviews,
  ...revisionNotice,
  ...roleWarnings,
  ...schemaView,
  ...session,
  ...setup,
  ...shellBar,
  ...sidebar,
  ...subscriptionBanner,
  ...unusualEntries,
} as const;

export const EN_AREAS = {
  code,
  account,
  accountCodePicker,
  adminAgents,
  adminBilling,
  adminSettings,
  agentRequests,
  aging,
  bank,
  bankStatements,
  billExtraction,
  boundedRead,
  changeSummary,
  columnChooser,
  common,
  design,
  designSummary,
  diffView,
  displayPreferences,
  entityList,
  entityRecord,
  financeSettings,
  format,
  home,
  importPage,
  inbox,
  incidents,
  industryPackPanel,
  industryPacks,
  layout,
  login,
  notifications,
  notificationSettings,
  oidcNotice,
  ownIndustryPack,
  platform,
  platformAccessRequests,
  platformDetail,
  platformIncidents,
  platformIncidentsDetail,
  platformNew,
  platformReviews,
  platformUsers,
  platformUsersDetail,
  readBillPanel,
  recordQuery,
  recordQuestionBox,
  recordSearch,
  referencePicker,
  refusalNotice,
  reportsAging,
  reportsPeriodClose,
  reportsWht,
  requestAccess,
  requestFailure,
  review,
  reviews,
  revisionNotice,
  roleWarnings,
  schemaView,
  session,
  setup,
  shellBar,
  sidebar,
  subscriptionBanner,
  unusualEntries,
  moduleBilling,
  einvoicing,
  einvoicePanel,
  pharma,
  trackTrace,
  integrations,
  pharmacovigilance,
  teamChat,
  crm,
  recruiting,
  careers,
  adminScim,
  reportBuilder,
  reportSchedule,
  adminSaml,
  webPush,
  phoneDevices,
  receivedEinvoice,
  adminMessageSender,
  adminPaymentGateway,
  subjectAccess,
  bankFeeds,
} as const;
