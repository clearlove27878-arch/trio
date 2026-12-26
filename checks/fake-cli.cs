// Offline protocol fixture. No endpoint, credentials, logging or filesystem writes.
using System;
using System.Linq;
using System.IO;
using System.Reflection;
using System.Web.Script.Serialization;
class Client {
  static void Send(object message){Console.WriteLine(new JavaScriptSerializer().Serialize(message));}
  static int Main(string[] args){
    if(args.Contains("models")){
      Console.WriteLine("gemini-4-neon-high Gemini 4 Neon (High)");
      Console.WriteLine("gemini-helium-high Gemini Helium (High)");
      return 0;
    }
    if(args.Contains("--help")){Console.WriteLine("--conversation ID");return 0;}
    if(Environment.GetEnvironmentVariable("CODEX_ANTIGRAVITY_BRIDGE_DEPTH")!="1")return 3;
    var input=Console.In.ReadToEnd();
    if(input.Length==0)return 4;
    if(input.Contains("TEST_DELAY"))System.Threading.Thread.Sleep(7000);
    string thread="66a767b9-8ee2-43a6-90f1-14fa48823c40";
    if(Path.GetFileName(Assembly.GetExecutingAssembly().Location)=="codex.exe"){
      Send(new {type="thread.started",thread_id=thread});
      Send(new {type="item.completed",item=new {type="agent_message",text="OK-CODEX"}});
      Send(new {type="turn.completed"});
    }else{
      bool resume=args.Contains("--conversation="+thread);
      string answer=resume?"{\"files\":[{\"path\":\"result.txt\",\"content\":\"119\\n\"}]}":"OK-AGY";
      Send(new {@event="result",result=new {status="SUCCESS",response=answer,conversation_id=thread}});
    }
    return 0;
  }
}
