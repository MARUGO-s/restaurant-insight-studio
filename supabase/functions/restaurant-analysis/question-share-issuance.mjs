import { deriveShareIdentity } from "../_shared/share-store-identity.mjs";

// actor is the server-verified Auth subject. Only the report ID comes from the UI.
export async function issueQuestionShare(actor, reportId, rpc) {
  const args = {p_user_id: actor, p_report_id: reportId};
  const snapshot = await rpc("restaurant_insight_question_source", args);
  if (!snapshot) return null;
  const result = await rpc("restaurant_insight_issue_question_share", {
    ...args, p_snapshot: snapshot, p_proof: deriveShareIdentity(snapshot),
  });
  if (!result) return null;
  if (result.reviewRequired === true) return {token:null, reviewRequired:true};
  if (typeof result.token !== "string" || !/^[a-f0-9]{64}$/.test(result.token) || typeof result.questionEnabled !== "boolean") throw Error("Invalid share receipt");
  return {token:result.token, questionEnabled:result.questionEnabled};
}
