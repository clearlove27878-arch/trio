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
  sealed class State {
    public string Label,Tone;
    public State(string label,string tone){Label=label;Tone=tone;}
  }
  D[] Jobs(string who){return tasks.Where(x=>Str(x,"owner")==who).ToArray();}
  D Job(string who){
    var group=Jobs(who);
    return group.FirstOrDefault(t=>Str(t,"state")!="done")??group.LastOrDefault();
  }
  static State MemberState(D member){
    switch(Str(member,"state")){
      case "running":return new State("进行中","work");
      case "waiting":return new State("等待中","wait");
      case "failed":return new State("失败","failed");
      case "done":return new State("已完成","done");
      default:return new State("未上报","idle");
    }
  }
  State JobState(D t){
    if(t==null)return new State("未分配","idle");
    switch(Str(t,"state")){
      case "queued":return new State("等待调度","wait");
      case "done":return new State("已完成","done");
      case "failed":return new State("失败","failed");
      case "unknown":return new State("待核对","failed");
      case "stopping":return new State("终止中","wait");
      case "planned":return new State("待复核","wait");
      case "running":return Str(t,"observation")=="unavailable"?new State("心跳未知","wait"):Str(t,"observation")=="stale"?new State("心跳延迟","wait"):new State("进行中","work");
    }
    if(!Yes(t,"current")&&Items(t,"blockedBy").Any())return new State("等前序","idle");
    if(Str(t,"owner")==DS&&NeedsGrant)return new State("待授权","wait");
    if(Str(t,"id")=="accept")return new State("待验收","wait");
    return Str(t,"owner")==Host?new State("待处理","wait"):new State("待派发","idle");
  }
  State AgentState(string who){
    var t=Job(who);
    if(t==null&&who==DS&&Grant=="off")return new State("已停用","idle");
    if(who==Host&&active!=null&&Str(active,"owner")!=Host){
      if(Str(active,"state")=="planned")return new State("待复核","wait");
      if(IsRunning||members.Any(m=>Str(m,"state")=="running"))return new State("协作中","work");
      return new State("等待中","idle");
    }
    return JobState(t);
  }
  string Work(D t){
    if(t==null)return "未分配任务";
    if(Str(t,"state")=="queued")return "桥接空闲后自动执行";
    if(Str(t,"id")=="review"&&Str(t,"owner")==Host)return "主控审阅";
    if(Str(t,"state")!="done"){
      if(Yes(t,"planOnly"))return "只读分析";
      if(Str(t,"stage")=="plan")return "只读规划";
      if(Str(t,"stage")=="write")return "编写与初测";
    }
    return Str(t,"title");
  }
  string Duty(string who){
    if(who==Host&&active!=null&&Str(active,"owner")!=Host){
      if(Str(active,"state")=="planned")return "复核 DS 计划";
      return "统筹与验收";
    }
    return Work(Job(who));
  }
  static string Brief(D t){return Str(t,"brief")!=""?Str(t,"brief"):Str(t,"summary");}
  State Status(){
    if(error!="")return new State("读取失败","failed");
    if(room==null)return new State("待命","idle");
    if(Done)return new State("已验收","done");
    if(Stopping)return new State("终止中","wait");
    if(Str(active,"state")=="queued")return JobState(active);
    if(tasks.Count(Live)>1)return new State("并行中","work");
    if(IsRunning)return new State("协作中","work");
    return JobState(active);
  }
  Grid Header(){
    var brand=Row(Icon("trio",25,Blue,2.1),Inset(Text("Trio",22,Ink,true),6));
    if(origin==""&&back==null){
      brand.Cursor=Cursors.SizeAll;
      brand.MouseLeftButtonDown+=(o,e)=>{var w=Window.GetWindow(this);if(w!=null&&e.LeftButton==MouseButtonState.Pressed)w.DragMove();};
    }
    var line=Inset(new Border{Width=1,Height=19,Background=Paint("#C7D6EC")},13,0,7);
    var title=room==null?"协作看板":Str(room,"title");
    var name=Text(title,15,Ink,true);name.MaxWidth=back==null?203:174;
    var project=Flex(Click("rooms",title,Inset(Row(name,Inset(Icon("down",16),6)),6,6,5,6),ShowRooms));
    project.HorizontalAlignment=HorizontalAlignment.Left;project.VerticalAlignment=VerticalAlignment.Center;
    var st=Status();
    var state=Inset(Row(Icon(StatusIcon(st.Tone),18,Tone(st.Tone),2.4),Inset(Text(st.Label,14,Tone(st.Tone),true),5)),5,0,6);
    var menu=Click("menu","协作选项",Icon("dots",21,Sub,3.5),ShowMenu);menu.Width=29;menu.Height=31;
    var exit=Click("close","关闭",Icon("close",18),dismiss);exit.Width=27;exit.Height=31;
    Button ret=null;
    if(back!=null){
      ret=Click("back","返回监控",Row(Icon("back",16,Blue),Inset(Text("监控",14,Blue,true),3)),back);
      ret.Width=58;ret.Height=31;ret.Margin=new Thickness(6,0,5,0);
    }
    var header=Inset(Cols(brand,line,project,state,menu,ret,exit),21,0,13);
    header.Height=51;return header;
  }

  readonly Dictionary<TranslateTransform,PathGeometry> wires=new Dictionary<TranslateTransform,PathGeometry>();
  void StartMotion(){
    if(!SystemParameters.ClientAreaAnimation)return;
    foreach(var item in wires)foreach(bool x in new[]{true,false}){
      var move=new DoubleAnimationUsingPath{PathGeometry=item.Value,Source=x?PathAnimationSource.X:PathAnimationSource.Y,
        Duration=TimeSpan.FromSeconds(2.8),RepeatBehavior=RepeatBehavior.Forever,AutoReverse=true};
      item.Key.BeginAnimation(x?TranslateTransform.XProperty:TranslateTransform.YProperty,move);
    }
  }
  void StopMotion(){
    foreach(var p in wires.Keys){
      p.BeginAnimation(TranslateTransform.XProperty,null);p.BeginAnimation(TranslateTransform.YProperty,null);
    }
  }
  void Wire(Canvas canvas,string who,string path){
    bool alive=Live(Job(who));
    var line=new Stroke{Data=Geometry.Parse(path),Stroke=Paint(alive?"#355ED4":Job(who)==null?"#ABBFDC":"#7897D8"),
        StrokeThickness=alive?2.3:1.6,IsHitTestVisible=false};
    Put(canvas,line,0,0);
    if(!alive)return;
    var route=PathGeometry.CreateFromGeometry(line.Data);route.Freeze();
    Point mid,tangent;route.GetPointAtFractionLength(.5,out mid,out tangent);
    var particle=new TranslateTransform(mid.X,mid.Y);
    wires.Add(particle,route);
    var dot=new Dot{Width=9,Height=9,Fill=Paint("#3D66D9"),Stroke=Brushes.White,StrokeThickness=2,RenderTransform=particle,IsHitTestVisible=false};
    Put(canvas,dot,-4.5,-4.5);
  }
  Button Node(string who,bool main,double width){
    var state=AgentState(who);
    var content=new Grid{Width=width,Height=width*1.12};
    content.Children.Add(Hexagon(width,Live(Job(who))));
    var glyph=Logo(who,width*(who==DS?.52:.47));
    glyph.Opacity=Job(who)==null&&room!=null?.58:1;
    content.Children.Add(glyph);
    if(room!=null&&!(main&&expanded&&members.Length>0)){
      bool success=state.Tone=="done";
      var dot=Box(Icon(StatusIcon(state.Tone),success?13:15,success?"White":Tone(state.Tone),success?3:2.2),success?"#21A47B":"White",13);
      dot.BorderBrush=Brushes.White;dot.BorderThickness=new Thickness(2);dot.Width=dot.Height=21;
      dot.HorizontalAlignment=HorizontalAlignment.Right;dot.VerticalAlignment=VerticalAlignment.Bottom;
      dot.Margin=new Thickness(0,0,0,8);content.Children.Add(dot);
    }
    var b=Click("node-"+who,Agent(who)+" · "+state.Label,content,()=>ShowAgent(who),16,"Transparent","Transparent");
    var tr=new TranslateTransform();b.RenderTransform=tr;
    b.MouseEnter+=(o,e)=>tr.BeginAnimation(TranslateTransform.YProperty,new DoubleAnimation(-3,TimeSpan.FromMilliseconds(140)));
    b.MouseLeave+=(o,e)=>tr.BeginAnimation(TranslateTransform.YProperty,new DoubleAnimation(0,TimeSpan.FromMilliseconds(135)));
    return b;
  }
  void AddNode(Canvas map,string who,double center,bool main){
    bool nested=main&&expanded&&members.Length>0;
    double width=main&&!nested?76:65,cy=nested?40:main?47:54;
    Put(map,Node(who,main,width),center-width/2,cy-width*.56);
    var label=Row(Text(Agent(who),16,"#253652",true),main?Inset(Box(Text("主控",13,Blue,true),"#DFE9FF",6,6,1),6):null);
    label.HorizontalAlignment=HorizontalAlignment.Center;
    var title=Click("name-"+who,Agent(who),label,()=>ShowAgent(who));
    title.Width=144;title.Height=30;Put(map,title,center-72,94);
  }
  FrameworkElement Map(){
    var map=new Canvas{Width=540,Height=133,UseLayoutRounding=false};
    Wire(map,Peer,"M270 46 C198 78 155 32 92 54");
    Wire(map,DS,"M270 46 C338 28 387 78 448 54");
    AddNode(map,Peer,92,false);AddNode(map,Host,270,true);AddNode(map,DS,448,false);
    if(expanded){
      for(int i=0;i<Math.Min(2,members.Length);i++){
        var m=members[i];string label=Str(m,"name");bool extra=i==1&&members.Length>2;
        var cluster=new Grid{Width=38,Height=43};
        cluster.Children.Add(Hexagon(38));
        if(extra){
          var more=Text("+"+(members.Length-1),16,Blue,true);more.HorizontalAlignment=HorizontalAlignment.Center;cluster.Children.Add(more);
        }else cluster.Children.Add(Icon(RoleIcon(label),23,i==0?Blue:"#8363BA",2.3));
        var b=Click("sat-"+i,extra?"全部子代理":label+" · "+Str(m,"note"),cluster,()=>{if(extra)ShowMembers();else ShowMember(m);},12,"Transparent","Transparent");
        Put(map,b,members.Length==1?304:i==0?198:304,51);
      }
    }
    return new Viewbox{Child=map,Height=133,Stretch=Stretch.Uniform,StretchDirection=StretchDirection.DownOnly};
  }
  FrameworkElement Progress(){
    var body=new StackPanel{Margin=new Thickness(16,10,16,10)};
    int finished=tasks.Count(t=>Str(t,"state")=="done"),count=tasks.Count(Live);
    var title=Done?"任务已验收":Stopping?"等待 DS 终止":count>1?"两项任务并行中":
      tasks.Any(t=>Str(t,"state")=="unknown")?"待核对原调用":
      Str(active,"state")=="queued"?Agent(Str(active,"owner"))+" · 等待调度":
      count==1?Agent(Str(active,"owner"))+" · "+Work(active):
      Str(active,"state")=="running"?JobState(active).Label:
      Str(active,"state")=="ready"&&Str(active,"owner")!=DS?Str(active,"title"):Phase;
    elapsed=Inset(Text("00:00",14,Sub),5,0,10);
    var top=Cols(Flex(Text(title,16,Ink,true)),Text(finished+" / "+tasks.Length+" 已完成",14,Sub,true),Inset(Icon("clock",16),16),elapsed,Icon("right",17));
    top.Height=24;body.Children.Add(top);
    var rail=new System.Windows.Controls.Primitives.UniformGrid{Rows=1,Height=6,Margin=new Thickness(-2,10,-2,0)};
    foreach(var t in tasks){
      var state=JobState(t);bool done=state.Tone=="done";
      var segment=Box(null,done?"#5375D8":"#E3EAF5",4);
      if(!done&&Yes(t,"current")){
        segment.Background=Live(t)?Fade("#5175D7","#9CB8FF",0):Paint(state.Tone=="failed"?"#D67971":"#E8BA66");
      }
      rail.Children.Add(Inset(segment,2,0,2));
    }
    body.Children.Add(rail);
    var btn=Click("progress","任务进度 · "+Phase,body,ShowStages,16,"Transparent","#08345ECA");
    var grid=Card(btn);grid.Height=62;return grid;
  }
  string DsLabel(){
    if(Done)return "DS "+(Yes(room,"remember")?"免询问":"已结束");
    if(Grant=="off")return "DS 已停用";
    if(NeedsGrant)return "DS 待授权";
    if(Yes(room,"remember"))return "DS 免询问";
    if(Grant=="auto"||Grant=="once")return "DS 已授权";
    return "DS 授权";
  }
  void ToggleFocus(){
    if(list!=null)offsets[tab]=list.VerticalOffset;
    list=null;focused=!focused;HideDialog();Render();viewport.ScrollToTop();
  }
  void ToggleMembers(){
    if(members.Length==0){ShowAgent(Host);return;}
    if(list!=null)offsets[tab]=list.VerticalOffset;
    expanded=!expanded;tab=0;list=null;offsets[0]=0;HideDialog();Render();
  }
  void ChangeTab(int index){
    if(list!=null)offsets[tab]=list.VerticalOffset;
    tab=index;list=null;HideDialog();RenderSheet();if(!focused)viewport.ScrollToBottom();
  }
  void RenderSheet(){
    if(sheet==null)return;
    double scroll=offsets[tab];
    sheet.Children.Clear();
    var inner=Inset(new Grid(),16,0,16);
    sheet.Children.Add(inner);
    inner.RowDefinitions.Add(new RowDefinition{Height=new GridLength(52)});
    inner.RowDefinitions.Add(new RowDefinition());
    var bar=new DockPanel{LastChildFill=false};
    var sep=new Border{BorderBrush=Paint(Line),BorderThickness=new Thickness(0,0,0,1)};
    inner.Children.Add(sep);inner.Children.Add(bar);
    var tone=NeedsGrant?"wait":Grant=="off"||Done?"idle":"work";
    var chip=Click("grant",DsLabel(),Box(Row(Icon("shield",16,Tone(tone)),Inset(Text(DsLabel(),13.5,Tone(tone),true),5)),"Transparent",0,8,0),ShowGrant,8,Tint(tone),"#DFE9FD");
    chip.Height=30;chip.VerticalAlignment=VerticalAlignment.Center;
    var zoom=Click("zoom",focused?"还原工作区":"放大工作区",Icon(focused?"restore":"expand",18,Blue,2),ToggleFocus,8,"#EDF3FF","#DFE9FD");
    zoom.Height=zoom.Width=31;zoom.VerticalAlignment=VerticalAlignment.Center;zoom.Margin=new Thickness(8,0,0,0);
    DockPanel.SetDock(zoom,Dock.Right);bar.Children.Add(zoom);
    DockPanel.SetDock(chip,Dock.Right);bar.Children.Add(chip);
    var names=new[]{"成员分工","时间线","产出"};
    var ids=new[]{"team","log","folder"};
    for(int i=0;i<3;i++){
      int index=i;string color=tab==i?Blue:Sub;
      var tile=new Grid();
      tile.Children.Add(Row(Icon(ids[i],17,color),Inset(Text(names[i],14,color,true),6)));
      if(tab==i)tile.Children.Add(new Border{CornerRadius=new CornerRadius(3),Height=3,VerticalAlignment=VerticalAlignment.Bottom,Background=Paint("#4166D5")});
      var button=Click("tab-"+i,names[i],tile,()=>ChangeTab(index));
      bar.Children.Add(Inset(button,0,0,15));
    }
    var items=new StackPanel();
    list=new ScrollViewer{VerticalScrollBarVisibility=ScrollBarVisibility.Auto,HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled,Content=items};
    Grid.SetRow(list,1);inner.Children.Add(list);
    if(tab==0){
      bool grouped=expanded&&members.Length>0;
      double height=grouped?(members.Length==1?67:55):62;
      foreach(string who in new[]{Host,Peer,DS}){
        bool tree=who==Host&&members.Length>0;
        var name=Row(Logo(who),Inset(Text(Agent(who),14.5,"#253652",true),9));
        if(tree&&!grouped)name.Children.Add(Inset(Box(Text("+"+members.Length,13,Blue,true),"#EEF3FF",5,5,0),7));
        string key=tree?"expand":"agent-"+who;
        string label=tree?(grouped?"收起子代理":"展开子代理"):Agent(who)+" · "+Duty(who);
        var owner=who;
        Action click=()=>{if(tree)ToggleMembers();else ShowAgent(owner);};
        if(!grouped||focused)MemberDetail(items,key,label,name,who,click);
        else AddMemberRow(items,key,label,name,Brief(Job(who))==""?Duty(who):Brief(Job(who)),AgentState(who),tree?"up":"right",height,click,false);
        if(!tree||!grouped)continue;
        int k=0;
        foreach(var m in members){
          var member=m;string title=Str(m,"name");
          var text=Flex(Inset(Text(title,14,Ink,true),7));
          var sub=Cols(Inset(Icon(RoleIcon(title),18,RoleIcon(title)=="pen"?"#8863C8":Blue),20),text);
          AddMemberRow(items,"member-"+k++,title,sub,Str(m,"note"),MemberState(m),"right",focused?54:members.Length==1?50:47,()=>ShowMember(member),true);
        }
      }
    }else if(tab==1){
      int entry=0;
      foreach(var item in events.Reverse()){
        string actor=Str(item,"actor"),msg=Str(item,"msg");
        var who=Inset(Logo(actor,20),10,0,10);who.ToolTip=Agent(actor);
        var line=Cols(Text(Time(Str(item,"at")),14,Sub),who,Flex(Text(Agent(actor)+" · "+msg,focused?15:14.5,Ink,false,true)));
        var e=item;
        var read=Click("event-"+entry++,"查看事件",Inset(line,0,10,5,10),()=>ShowEvent(e));
        items.Children.Add(Divider(read,items.Children.Count>0));
      }
    }else{
      items.Children.Add(Click("workspace","工作区",Inset(Cols(Icon("folder",19,Blue),Flex(Inset(Text(Str(room,"workspace"),14,Sub),10)),Icon("right",16)),0,10,2,10),ShowWorkspace));
      int i=0;
      foreach(var item in tasks){
        var t=item;
        string label=Agent(Str(t,"owner"))+" · "+Str(t,"title");
        string preview=Str(t,"result");if(preview=="")preview=JobState(t).Label;
        if(HasDelivery(t)){
          var files=Rows(t,"artifacts");
          preview=Str(files[0],"path")+(files.Length>1?" 等 "+files.Length+" 个文件":"");
        }
        var lines=new StackPanel();
        lines.Children.Add(Text(label,14,Ink,true));lines.Children.Add(Text(focused?preview:preview.Replace('\n',' '),focused?15:14,Sub,false,focused));
        var content=Cols(Inset(Icon("doc",20,Blue),0,0,10),Flex(lines),Icon("right",16));
        items.Children.Add(Divider(Click("result-"+i++,label,Inset(content,0,7,2,7),()=>ShowTask(t)),true));
      }
    }
    if(scroll>0)list.ScrollToVerticalOffset(scroll);
  }
  void MemberDetail(StackPanel body,string key,string label,FrameworkElement name,string who,Action click){
    var t=Job(who);var state=AgentState(who);
    var detail=Brief(t);
    if(detail=="")detail=Duty(who);
    if(who==Host&&tasks.Count(Live)>1)detail="统筹并行任务，核对两方结果";
    var content=new StackPanel{VerticalAlignment=VerticalAlignment.Center};
    var first=Cols(Flex(name),Pill(state.Label,state.Tone),Inset(Icon("right",16,"#74829A"),9));
    content.Children.Add(first);
    var shortText=Text(detail,15,"#314565",false,true);
    if(!focused){shortText.MaxHeight=42;shortText.TextTrimming=TextTrimming.CharacterEllipsis;shortText.ToolTip=detail;}
    content.Children.Add(Inset(shortText,32,5,16));
    if(focused&&t!=null){
      string full=Str(t,"result");
      if(full!=""&&full!=detail)content.Children.Add(Inset(Text(full,15,Ink,false,true),32,6,16,0));
      string when=Time(Str(t,"started")),end=Time(Str(t,"ended"));
      if(when!="")content.Children.Add(Inset(Text(when+(end==""?" 开始":" — "+end),14,Sub),32,6,0,0));
    }
    var b=Click(key,label,Inset(content,0,focused?15:9,0,focused?15:9),click);
    b.MinHeight=focused?106:92;
    body.Children.Add(Divider(b,body.Children.Count>0));
  }
  static Border Divider(UIElement content,bool visible){
    return new Border{Child=content,BorderBrush=Paint("#E9EFF7"),BorderThickness=new Thickness(0,visible?1:0,0,0)};
  }
  void AddMemberRow(StackPanel listBody,string key,string label,FrameworkElement name,string work,State state,string arrow,double height,Action click,bool child){
    name.Width=143;name.HorizontalAlignment=HorizontalAlignment.Left;
    var row=Cols(name,Flex(Inset(Text(work,14,"#394B66"),0,0,6)),Pill(state.Label,state.Tone),Inset(Icon(arrow,16,"#74829A"),10));
    var b=Click(key,label,row,click,child?0:8,child?"#F5F8FF":"Transparent");
    var line=Divider(b,!child&&listBody.Children.Count>0);line.Height=height;listBody.Children.Add(line);
  }
}
