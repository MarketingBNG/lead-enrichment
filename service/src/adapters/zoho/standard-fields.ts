/**
 * TEMPORARY: Zoho standard field API names for Tasks / Calls / Events / Notes / Users.
 * config/zoho-mapping.yaml (ZohoMapping) has no taskFields/activityFields/noteFields yet, so these
 * live here as the single place in code that names them. See foundation_requests in the zoho module
 * report: once the mapping gains these sections, createZohoCrm should read them from config (§5).
 * Field docs: https://www.zoho.com/crm/developer/docs/api/v8/field-meta.html
 */
export const ZOHO_STANDARD_FIELDS = {
  task: {
    subject: "Subject",
    dueDate: "Due_Date", // date only (yyyy-MM-dd)
    owner: "Owner",
    status: "Status",
    description: "Description",
    whatId: "What_Id",
    whoId: "Who_Id",
    seModule: "$se_module",
    openStatus: "Not Started",
    doneStatus: "Completed",
    closedTime: "Closed_Time",
  },
  call: {
    subject: "Subject",
    callType: "Call_Type",
    startTime: "Call_Start_Time",
    duration: "Call_Duration",
    durationSec: "Call_Duration_in_seconds",
    recording: "Voice_Recording__s",
    owner: "Owner",
    description: "Description",
    result: "Call_Result",
    /** Call_Type value of a call the lead made that nobody answered: not a call made to the lead. */
    missedType: "Missed",
    /** Outgoing_Call_Status of an outbound call: Completed, or one of these. Empty on inbound and missed calls. */
    outgoingStatus: "Outgoing_Call_Status",
    /** Booked for later; Zoho turns Scheduled into Overdue when the time passes and nobody marks it done. Nobody has called. */
    bookedStatuses: ["Scheduled", "Overdue"],
    /** Booked, then called off. */
    cancelledStatus: "Cancelled",
    whatId: "What_Id",
    whoId: "Who_Id",
    seModule: "$se_module",
  },
  event: {
    title: "Event_Title",
    start: "Start_DateTime",
    end: "End_DateTime",
    owner: "Owner",
    description: "Description",
    whatId: "What_Id",
    seModule: "$se_module",
  },
  note: { title: "Note_Title", content: "Note_Content", parent: "Parent_Id" },
} as const;
