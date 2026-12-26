using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Globalization;
using System.Diagnostics;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Automation;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using System.Web.Script.Serialization;
using D=System.Collections.Generic.Dictionary<string,object>;
using Stroke=System.Windows.Shapes.Path;
using Dot=System.Windows.Shapes.Ellipse;

public partial class TrioPanel:UserControl {
  CheckBox keep;
  Border roomPicker;
  string pickerKey="";
  void HideDialog(){
    if(dim!=null){
      if(dim==roomPicker)dim.Visibility=Visibility.Hidden;else surface.Children.Remove(dim);
      viewport.IsEnabled=true;
      if(IsLoaded)StartMotion();
    }
    dim=null;modal="";lastBeat=null;keep=null;
  }
  StackPanel Dialog(string key,string title,FrameworkElement icon){
    HideDialog();modal=key;
    if(roomPicker!=null&&key=="rooms"){surface.Children.Remove(roomPicker);roomPicker=null;}
    var root=new DockPanel{LastChildFill=true,Margin=new Thickness(19,16,19,18)};
    var close=Click("dismiss","关闭详情",Icon("close",18),HideDialog,16,"#F1F5FB","#E1EAFE");close.Width=close.Height=30;
    var header=Inset(Cols(Inset(icon,0,0,10),Flex(Inset(Text(title,18,Ink,true),0,0,5)),close),0,0,0,11);
    DockPanel.SetDock(header,Dock.Top);root.Children.Add(header);
    var body=new StackPanel();
    var scroll=new ScrollViewer{Content=body,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled};
    root.Children.Add(scroll);
    var card=Inset(Card(root,16),12,12,12,12);card.VerticalAlignment=VerticalAlignment.Bottom;
    dim=Box(card,"#43203253",15);
    if(surface.ActualHeight>1)dim.MaxHeight=surface.ActualHeight;
    dim.MouseLeftButtonDown+=(o,e)=>{if(e.OriginalSource==dim){e.Handled=true;HideDialog();}};
    viewport.IsEnabled=false;StopMotion();surface.Children.Add(dim);
    if(key!="rooms"&&IsLoaded&&SystemParameters.ClientAreaAnimation){
      var tr=new TranslateTransform();card.RenderTransform=tr;
      tr.BeginAnimation(TranslateTransform.YProperty,new DoubleAnimation(9,0,TimeSpan.FromMilliseconds(155)));
    }
    return body;
  }
  static Border Info(string message){
    return Inset(Box(Text(message,14.5,"#2E456B",false,true),"#F0F5FF",10,13,11),0,3,0,10);
  }
  static Border Field(string title,string text){
    var label=Text(title,14,Sub);label.Width=105;label.VerticalAlignment=VerticalAlignment.Top;
    var val=Text(text,14,Ink,true,true);val.TextAlignment=TextAlignment.Right;
    return Divider(Inset(Cols(label,Flex(val)),0,9,4,9),true);
  }
  static void Actions(StackPanel body,params Button[] buttons){
    var bar=new System.Windows.Controls.Primitives.UniformGrid{Rows=1};
    foreach(var b in buttons)if(b!=null)bar.Children.Add(Inset(b,4,0,4));
    if(bar.Children.Count>0)body.Children.Add(Inset(bar,-4,12,-4,0));
  }
  static Button Option(string key,string title,FrameworkElement img,Action action,string desc="",bool selected=false){
    var lines=new StackPanel();lines.Children.Add(Text(title,15,selected?Blue:Ink,true,true));
    if(desc!="")lines.Children.Add(Inset(Text(desc,14,Sub,false,true),0,3));
    var row=Cols(Inset(img,0,0,11),Flex(lines),Inset(Icon(selected?"ok":"right",17,selected?Blue:Sub),6));
    return Click(key,title,Inset(row,10,11,10,11),action,10,selected?"#EEF3FF":"Transparent");
  }
  void Message(string title,string message){
    var panel=Dialog("message",title,Icon("warn",21,Amber));
    panel.Children.Add(Info(message));
    Actions(panel,ActionButton("ack","知道了",HideDialog,"primary"));
  }
  void ShowEvent(D e){
    var actor=Str(e,"actor");var body=Dialog("event",Agent(actor)+" · "+Time(Str(e,"at")),Logo(actor,23));
    body.Children.Add(Info(Str(e,"msg")));
    if(actor==Codex||actor==AG||actor==DS)
      Actions(body,ActionButton("event-owner","查看成员任务",()=>ShowAgent(actor),"primary"));
  }
  void ShowRooms(){
    string key=id+"|"+String.Join("|",rooms.Select(x=>Str(x,"id")+":"+Str(x,"rev")+":"+Str(x,"updated")));
    if(roomPicker!=null&&pickerKey==key){
      HideDialog();modal="rooms";dim=roomPicker;
      dim.MaxHeight=surface.ActualHeight>1?surface.ActualHeight:Double.PositiveInfinity;
      viewport.IsEnabled=false;StopMotion();dim.Visibility=Visibility.Visible;return;
    }
    var panel=Dialog("rooms","切换任务",Icon("folder",22,Blue));
    roomPicker=dim;pickerKey=key;
    if(rooms.Length==0)panel.Children.Add(Info("暂无可切换的任务"));
    foreach(var item in rooms){
      string value=Str(item,"id"),host=Str(item,"host");
      panel.Children.Add(Option("room-"+value,Str(item,"title"),Logo(host,21),()=>SelectRoom(value),
        Agent(host)+" 主控"+(Str(item,"phase")==""?"":"  ·  "+Str(item,"phase"))+(Str(item,"updated")==""?"":"  ·  "+LocalStamp(Str(item,"updated"))),id==value));
    }
  }
  static string LocalStamp(string s){
    DateTime t;return DateTime.TryParse(s,out t)?t.ToLocalTime().ToString("MM/dd HH:mm"):"";
  }
  void ShowMenu(){
    var panel=Dialog("menu","协作选项",Icon("trio",22,Blue));
    panel.Children.Add(Option("pick","切换任务",Icon("folder"),ShowRooms));
    if(room!=null){
      if(members.Length>0)panel.Children.Add(Option("toggle",expanded?"收起子代理":"展开子代理",Icon("team"),ToggleMembers));
      panel.Children.Add(Option("stages","任务进度与分配",Icon("swap"),ShowStages));
      panel.Children.Add(Option("authorization","DeepSeek 授权与用量",Icon("shield"),ShowGrant));
      panel.Children.Add(Option("scope","工作区与目标文件",Icon("doc"),ShowWorkspace));
    }
    panel.Children.Add(Option("refresh","刷新",Icon("log"),()=>{HideDialog();Refresh();}));
    if(back!=null)panel.Children.Add(Option("return","返回监控",Icon("back"),back));
  }
  void ShowMembers(){
    var body=Dialog("members",Agent(Host)+" 的子代理",Icon("team",22,Blue));
    int i=0;
    foreach(var item in members){
      var member=item;
      body.Children.Add(Option("child-"+i++,Str(item,"name")+" · "+MemberState(item).Label,Icon(RoleIcon(Str(item,"name")),20,Blue),()=>ShowMember(member),Str(item,"note")));
    }
  }
  void ShowMember(D member){
    string name=Str(member,"name");
    var body=Dialog("member",name,Icon(RoleIcon(name),23,Blue));
    body.Children.Add(Info(Str(member,"note")));
    body.Children.Add(Field("状态",MemberState(member).Label));body.Children.Add(Field("主控",Agent(Host)));
    body.Children.Add(Field("最近更新",Time(Str(member,"at"))));
    Actions(body,ActionButton("history","查看时间线",()=>ChangeTab(1)),ActionButton("all","全部子代理",ShowMembers,"primary"));
  }
  void ShowModel(StackPanel body,D job){
    string model=Str(job,"model"),level=Str(job,"effort");
    if(model==""||Str(job,"owner")==Host)return;
    if(level!=""&&!model.EndsWith("-"+level))model+=" · "+level;
    body.Children.Add(Field("指定模型",model));
  }
  void ShowAgent(string who){
    var body=Dialog("agent",Agent(who)+(who==Host?" · 主控":""),Logo(who,25));
    var brief=Brief(Job(who));
    body.Children.Add(Info((brief==""?Duty(who):brief)+"  ·  "+AgentState(who).Label));
    ShowModel(body,Job(who));
    if(room==null)return;
    var last=events.LastOrDefault(e=>Str(e,"actor")==who);
    if(last!=null)body.Children.Add(Field("最近动作",Str(last,"msg")));
    if(who==Host&&members.Length>0)body.Children.Add(Option("all","子代理 · "+members.Length,Icon("team"),ShowMembers));
    foreach(var job in Jobs(who))AddJob(body,job);
    if(who==DS){
      AddUsage(body);
      Actions(body,ActionButton("open-grant","授权与用量",ShowGrant,"primary"));
    }
    Actions(body,ActionButton("history","查看时间线",()=>ChangeTab(1)),ActionButton("jobs","任务分配",ShowStages));
  }
  void AddJob(StackPanel body,D job){
    var st=JobState(job);
    body.Children.Add(Option("step-"+Str(job,"id"),Str(job,"title"),Logo(Str(job,"owner"),21),()=>ShowTask(job),
      Agent(Str(job,"owner"))+" · "+st.Label));
  }
  void ShowStages(){
    if(room==null)return;
    var body=Dialog("stages","任务进度与分配",Icon("team",23,Blue));
    body.Children.Add(Info(Str(room,"title")));
    foreach(var t in tasks)AddJob(body,t);
    if(NeedsGrant)Actions(body,ActionButton("open-grant","处理 DS 授权",ShowGrant,"primary"));
  }
  bool HasDelivery(D task){
    return Str(task,"id")=="module"&&Str(task,"state")=="done"&&Str(task,"owner")!=Host&&
      !Yes(task,"textOnly")&&Str(task,"outputRoot")!=""&&Rows(task,"artifacts").Length>0;
  }
  void DeliveryRows(StackPanel body,D task){
    var files=Rows(task,"artifacts");
    var label=Cols(Flex(Text("交回结果",15,Ink,true)),Text(files.Length+" 个文件",14,Sub));
    body.Children.Add(Inset(label,0,12,4,6));
    var rows=new StackPanel();
    for(int i=0;i<files.Length;i++){
      int index=i;
      var file=files[i];string name=Str(file,"path");
      long n;long.TryParse(Str(file,"bytes"),out n);
      string size=n>=1024?(n/1024d).ToString("0.#")+" KB":n+" B";
      string status=Items(task,"reused").Contains(name)?"沿用上版":Items(task,"edited").Contains(name)?"局部修订":"已交付";
      rows.Children.Add(Divider(Option("artifact-"+i,name,Icon("doc",21,Blue),
        ()=>ShowDelivery(task,index),status+" · "+size),i>0));
    }
    body.Children.Add(Box(rows,"#F0F5FF",10,4,2));
  }
  bool loadingFile;
  async void ShowDelivery(D task,int index){
    if(loadingFile)return;
    var original=dim;string card=id,version=rev;
    string name=Str(Rows(task,"artifacts")[index],"path");
    loadingFile=true;
    try{
      var file=await Task.Run(()=>CLI("artifact "+card+" "+index+" "+version));
      if(detached||closed||original!=dim||card!=id||version!=rev)return;
      var body=Dialog("file","文件预览",Icon("doc",22,Blue));
      body.Children.Add(Text(name,15,Ink,true,true));
      Actions(body,ActionButton("file-back","返回交回结果",()=>ShowTask(task)),
        ActionButton("file-locate","在文件夹中显示",()=>LocateDelivery(Str(file,"file")),"primary"));
      if(Str(file,"text")==""){
        body.Children.Add(Info("此文件较大或不是 UTF-8 文本，请在文件夹中查看。"));
        return;
      }
      var preview=new TextBox{Text=Str(file,"text"),IsReadOnly=true,IsUndoEnabled=false,TextWrapping=TextWrapping.Wrap,
        FontSize=15,Foreground=Paint(Ink),Background=Paint("#F0F5FF"),BorderThickness=new Thickness(0),
        VerticalScrollBarVisibility=ScrollBarVisibility.Auto,MaxHeight=Math.Max(180,surface.ActualHeight-215)};
      AutomationProperties.SetAutomationId(preview,"artifact-preview");
      body.Children.Add(Inset(Box(preview,"#F0F5FF",10,12,11),0,12));
    }catch(Exception ex){
      if(!closed&&!detached&&original==dim&&card==id&&version==rev)Message("无法查看交付文件",ex.Message);
    }finally{loadingFile=false;}
  }
  void LocateDelivery(string file){
    try{
      if(!File.Exists(file))throw new IOException("交付文件已移动或删除。");
      string explorer=System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows),"explorer.exe");
      using(Process.Start(new ProcessStartInfo(explorer,"/select,\""+file+"\""){UseShellExecute=false})){}
    }catch(Exception ex){Message("无法定位交付文件",ex.Message);}
  }
  void ShowTask(D t){
    string task=Str(t,"id"),who=Str(t,"owner"),state=Str(t,"state");
    var body=Dialog("job",Str(t,"title"),Logo(who,24));
    body.Children.Add(Info(Agent(who)+" · "+JobState(t).Label));
    ShowModel(body,t);
    if(Brief(t)!="")body.Children.Add(Field("分工",Brief(t)));
    var needs=Items(t,"blockedBy").Select(x=>tasks.FirstOrDefault(j=>Str(j,"id")==x.ToString())).Where(j=>j!=null).Select(j=>Str(j,"title")).ToArray();
    if(needs.Length>0)body.Children.Add(Field("等待前序",String.Join("、",needs)));
    if(Str(t,"queuedAt")!="")body.Children.Add(Field("进入队列",LocalStamp(Str(t,"queuedAt"))));
    if(Str(t,"started")!="")body.Children.Add(Field("最近派发",LocalStamp(Str(t,"started"))));
    if(Str(t,"ended")!="")body.Children.Add(Field("结束时间",LocalStamp(Str(t,"ended"))));
    if(Yes(t,"current")&&Yes(t,"active")){
      body.Children.Add(Field("当前动作",Work(t)));
      if(who==DS&&Obj(room,"heartbeat")!=null){
        lastBeat=Inset(Text("",14,Sub),0,6,0,6);body.Children.Add(lastBeat);UpdateTime();
      }
    }
    if((task=="build"&&!Yes(t,"planOnly"))||task=="module")body.Children.Add(Option("scope","工作区与目标文件",Icon("folder"),ShowWorkspace));
    if(task=="module"){
      var turns=Rows(t,"turns");
      string session=turns.Any(x=>Yes(x,"resumed"))?"原会话已续接":Str(t,"conversation")!=""?"已记录会话":"等待首轮回执";
      var field=Field("会话",session);
      AutomationProperties.SetAutomationId(field,"module-session");body.Children.Add(field);
    }
    bool delivered=HasDelivery(t);
    if(delivered)DeliveryRows(body,t);
    else if(Items(t,"changes").Any()&&task!="module")body.Children.Add(Field("实际改动",String.Join("\n",Items(t,"changes"))));
    if(!delivered&&Str(t,"result")!=""){
      string label=task=="accept"?"验收记录":state=="failed"?"失败信息":state=="done"?"交回结果":"只读计划";
      body.Children.Add(Inset(Text(label,15,Ink,true),0,9,0,7));
      body.Children.Add(Info(Str(t,"result")));
    }
    if(state=="ready"&&!Yes(t,"active")&&Str(t,"digest")==""&&(task=="review"||task=="build"||task=="text")){
      string target=who!=Host?Host:task=="review"?Peer:DS;
      if(target!=DS||(Grant!="off"&&!Yes(room,"blocked"))){
        Actions(body,ActionButton("assign-"+task,"转交 "+Agent(target),()=>ConfirmAssign(t,target),"primary"));
      }
    }
    if(who==DS&&NeedsGrant)Actions(body,ActionButton("open-grant","处理 DS 授权",ShowGrant,"primary"));
    if(state=="queued"&&Yes(t,"current"))
      Actions(body,ActionButton("cancel-wait","取消排队并交回主控",Command("handover",task)));
    if(Yes(t,"current")&&!Yes(t,"active")&&(state=="planned"||state=="failed")&&who!=Host)
      Actions(body,ActionButton("handover","交回主控",Command("handover",task)));
  }
  void ConfirmAssign(D t,string target){
    var body=Dialog("assign","调整分工",Icon("swap",22,Blue));
    body.Children.Add(Info(Str(t,"title")));
    body.Children.Add(Field("当前成员",Agent(Str(t,"owner"))));body.Children.Add(Field("接手成员",Agent(target)));
    Actions(body,ActionButton("cancel","取消",()=>ShowTask(t)),ActionButton("confirm-assign","确认转交",Command("assign",Str(t,"id"),target),"primary"));
  }
  void ShowWorkspace(){
    var body=Dialog("workspace","工作区与目标文件",Icon("folder",22,Blue));body.Children.Add(Info(Str(room,"workspace")));
    var files=Items(room,"files").ToArray();
    if(files.Length==0)body.Children.Add(Text("未指定写入文件",14,Sub));
    foreach(var file in files)body.Children.Add(Inset(Text(file.ToString(),14,Ink,false,true),0,6,0,6));
  }
  void AddUsage(StackPanel body){
    var usage=Obj(room,"usage");
    if(usage!=null){
      body.Children.Add(Field("累计输入",Number(usage,"input")+" Token"));
      body.Children.Add(Field("累计输出",Number(usage,"output")+" Token"));
    }
    if(Str(room,"usageComplete")=="False"){
      body.Children.Add(Inset(Text("有 "+Str(room,"usageMissing")+" 个阶段未回报用量",14,Amber,false,true),0,6,0,8));
    }
  }
  void ShowGrant(){
    if(room==null)return;
    bool asked=NeedsGrant,remember=Yes(room,"remember"),disabled=Yes(room,"blocked"),stopping=Stopping;
    var body=Dialog("grant",asked?"是否允许 DeepSeek 参与本次任务？":"DeepSeek 授权与用量",Logo(DS,25));
    var pending=Jobs(DS).Where(t=>Str(t,"state")!="done").Select(t=>Str(t,"title")).ToArray();
    string label=Done?"任务已结束":disabled?"本任务禁止使用 DS":stopping?"等待原调用终止":asked?String.Join("、",pending):DsLabel();
    body.Children.Add(Info(label+" · "+Str(room,"title")));
    var estimate=Obj(room,"estimate");
    if(!Done&&Str(estimate,"inputMax")!="0"&&(HasDs||Grant=="off"&&!disabled)){
      body.Children.Add(Field("预估输入",Number(estimate,"inputMin")+"–"+Number(estimate,"inputMax")+" Token"));
      body.Children.Add(Field("预估输出",Number(estimate,"outputMin")+"–"+Number(estimate,"outputMax")+" Token"));
    }
    AddUsage(body);
    if(!Done&&HasDs){
      body.Children.Add(Field("工作区",Str(room,"workspace")));
      var files=Items(room,"files").ToArray();
      if(files.Length>0)body.Children.Add(Field("目标文件",String.Join("\n",files)));
    }
    if(remember)Actions(body,ActionButton("forget","关闭本项目后续任务免询问",Command("forget")));
    if(Done||disabled||stopping)return;
    if(Grant=="off"){
      body.Children.Add(Inset(Text("重新授权后，可在任务分配中转交给 DeepSeek。",14,Sub,false,true),0,7));
      Actions(body,ActionButton("reauthorize","重新授权本任务",Command("auto"),"primary"));return;
    }
    if(!HasDs){
      body.Children.Add(Inset(Text("当前没有待执行的 DeepSeek 任务",14,Sub),0,7));
      Actions(body,ActionButton("jobs","任务分配",ShowStages));return;
    }
    if(asked){
      if(Host==AG){
        keep=new CheckBox{Content="本项目后续任务免询问",FontSize=14.5,Foreground=Paint(Ink),VerticalContentAlignment=VerticalAlignment.Center};
        AutomationProperties.SetAutomationId(keep,"keep");body.Children.Add(Inset(keep,0,12,0,4));
      }
      Action allow=Command("allow"),always=Command("remember");
      Actions(body,ActionButton("decline","由主控接手",Command("stop"),"danger"),
        ActionButton("allow","允许本任务",()=>{if(keep!=null&&keep.IsChecked==true)always();else allow();},"primary"));
    }else{
      Actions(body,ActionButton("stop","停用 DS",Command("stop"),"danger"),
        Host!=AG||remember?null:ActionButton("remember","开启项目免询问",Command("remember"),"primary"));
    }
  }
}
