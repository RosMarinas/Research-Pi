import { fauxProvider, fauxAssistantMessage, fauxToolCall, fauxThinking, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
export default function(pi) {
 const faux = fauxProvider({provider:"watch-faux", models:[{id:"first",reasoning:true},{id:"second",reasoning:true}]});
 pi.registerTool({name:"confirm_test",label:"Approval probe",description:"Synthetic approval",parameters:Type.Object({}),async execute(_id,_args,_signal,_update,ctx){const answer=await ctx.ui.confirm("Native subagent approval", "Continue the check?");return {content:[{type:"text",text:String(answer)}],details:{}}}});
 faux.setResponses([
  fauxAssistantMessage(fauxToolCall("confirm_test",{}),{stopReason:"toolUse"}),
  fauxAssistantMessage([fauxThinking("Inspect the observable command."), fauxToolCall("bash", {command:"printf native-watch-tool-output"})],{stopReason:"toolUse"}),
  fauxAssistantMessage("Native initial answer"),
  async (_ctx,_opts,_state,model) => { await new Promise(r=>setTimeout(r,500)); return fauxAssistantMessage(`Follow-up using ${model.id}`); },
  (_ctx,_opts,_state,model)=>fauxAssistantMessage(`Leader follow-up using ${model.id}`),
  async()=>{await new Promise(r=>setTimeout(r,500));return fauxAssistantMessage("Should be aborted");},
 ]);
 pi.registerProvider(faux.provider);
}
