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
  public static Button Launcher(bool dark){return AntigravityButton.Chip(dark);}
  static readonly string dir=System.IO.Path.GetDirectoryName(typeof(TrioPanel).Assembly.Location);
  static string Str(D data,string name){
    object value;return data!=null&&data.TryGetValue(name,out value)&&value!=null?value.ToString():"";
  }
  static bool Yes(D data,string name){return Str(data,name)=="True";}
  static D Obj(D data,string name){
    object v;return data!=null&&data.TryGetValue(name,out v)?v as D:null;
  }
  static IEnumerable<object> Items(D data,string name){
    object v;var list=data!=null&&data.TryGetValue(name,out v)?v as System.Collections.IEnumerable:null;
    return list==null?Enumerable.Empty<object>():list.Cast<object>();
  }
  static D[] Rows(D data,string name){return Items(data,name).OfType<D>().ToArray();}
  string Agent(string s){
    if(s==AG&&Host!=AG){
      string model=Str(Job(AG),"model");
      if(model.StartsWith("claude-"))return "Claude";
      if(model.StartsWith("gemini-")&&!model.Contains("orchestrator"))return "Gemini";
    }
    return s==Codex?"Codex":s==AG?"Antigravity":s==DS?"DeepSeek":s;
  }
  static string Time(string s){DateTime t;return DateTime.TryParse(s,out t)?t.ToLocalTime().ToString("HH:mm:ss"):"";}
  static string Number(D data,string key){
    long n;return long.TryParse(Str(data,key),out n)?n.ToString("N0",CultureInfo.InvariantCulture):"—";
  }
  internal static string NodePath(){
    string file=System.IO.Path.Combine(dir,"node.path");
    if(File.Exists(file)){
      string exe=File.ReadAllText(file).Trim();
      if(System.IO.Path.IsPathRooted(exe)&&String.Equals(System.IO.Path.GetFileName(exe),"node.exe",StringComparison.OrdinalIgnoreCase)&&File.Exists(exe))return exe;
    }
    string node=System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),@"nodejs\node.exe");
    return File.Exists(node)?node:"node.exe";
  }
  static D CLI(string args){
    var pi=new ProcessStartInfo(NodePath(),"--no-warnings trio.mjs "+args){
      WorkingDirectory=dir,CreateNoWindow=true,UseShellExecute=false,RedirectStandardOutput=true,StandardOutputEncoding=Encoding.UTF8};
    using(var p=Process.Start(pi)){
      var result=p.StandardOutput.ReadToEndAsync();
      if(!p.WaitForExit(args.StartsWith("stop ")?490000:12000)){
        p.Kill();throw new Exception("状态读取超时，请核对原任务");
      }
      var data=new JavaScriptSerializer{MaxJsonLength=8000000}.Deserialize<D>(result.Result);
      if(data==null||data.ContainsKey("error")||p.ExitCode!=0)throw new Exception(Str(data,"error")==""?"无法读取任务":Str(data,"error"));
      return data;
    }
  }

  readonly string origin;
  readonly Action back,dismiss;
  readonly Grid surface=new Grid(),page=new Grid{Height=608,VerticalAlignment=VerticalAlignment.Top,Background=Paint("#F4F7FC")};
  readonly ScrollViewer viewport=new ScrollViewer{VerticalScrollBarVisibility=ScrollBarVisibility.Hidden,HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled};
  readonly DispatcherTimer timer=new DispatcherTimer{Interval=TimeSpan.FromSeconds(1)};
  readonly HashSet<string> prompted=new HashSet<string>();
  D room,active;
  readonly Dictionary<string,D> history=new Dictionary<string,D>();
  static readonly string database=System.IO.Path.Combine(dir,".local",Environment.GetEnvironmentVariable("TRIO_TEST_UI")=="1"?"isolated-ui-test.db":"trio.db");
  DateTime lastRead;
  bool detached;
  D[] rooms=new D[0],tasks=new D[0],members=new D[0],events=new D[0];
  string id="",rev="",mark="",modal="",requestId="",error="";
  int tab,ticks;
  bool expanded,focused,pinned,reading,writing,rerun,closed;
  readonly double[] offsets=new double[3];
  TextBlock elapsed,lastBeat;
  Border dim;
  Grid sheet;
  ScrollViewer list;
  string Host{get{return (room==null?origin:Str(room,"host"))==AG?AG:Codex;}}
  string Peer{get{return Host==AG?Codex:AG;}}
  string Grant{get{return Str(room,"grant");}}
  bool HasDs{get{return tasks.Any(t=>Str(t,"owner")==DS&&Str(t,"state")!="done");}}
  bool NeedsGrant{get{return Grant=="ask"&&HasDs&&!Yes(room,"blocked");}}
  bool Done{get{return room!=null&&active==null;}}
  string Phase{get{return Str(room,"phase");}}
  static bool Live(D t){return Yes(t,"active")&&Str(t,"state")=="running"&&Str(t,"observation")!="unavailable"&&Str(t,"observation")!="stale";}
  bool IsRunning{get{return tasks.Any(Live);}}
  bool Stopping{get{return tasks.Any(t=>Str(t,"state")=="stopping");}}
  public TrioPanel():this("",null,null){}
  public TrioPanel(string host,Action onBack,Action onDismiss){
    origin=host;back=onBack;dismiss=onDismiss??Close;
    FontFamily=new FontFamily("Segoe UI, Microsoft YaHei UI");FontSize=14;UseLayoutRounding=true;
    TextOptions.SetTextFormattingMode(this,TextFormattingMode.Display);
    viewport.Content=page;surface.Children.Add(viewport);Content=surface;
    surface.SizeChanged+=(o,e)=>{
      surface.Clip=new RectangleGeometry(new Rect(e.NewSize),15,15);
      FitSheet();
      if(dim!=null)dim.MaxHeight=Math.Max(1,e.NewSize.Height);
      if(roomPicker!=null)roomPicker.MaxHeight=Math.Max(1,e.NewSize.Height);
    };
    viewport.PreviewMouseWheel+=(o,e)=>{
      if(viewport.ScrollableHeight<=0)return;
      if(list!=null&&list.IsMouseOver&&((e.Delta>0&&list.VerticalOffset>0)||(e.Delta<0&&list.VerticalOffset<list.ScrollableHeight)))return;
      viewport.ScrollToVerticalOffset(viewport.VerticalOffset-e.Delta*.55);e.Handled=true;
    };
    timer.Tick+=(o,e)=>{
      UpdateTime();if(++ticks%2!=0)return;
      if(tasks.Any(t=>Yes(t,"active"))||ticks%30==0||error!=""||lastRead!=Stamp())Refresh();
    };
    Unloaded+=(o,e)=>{detached=true;timer.Stop();StopMotion();history.Clear();rerun=false;};
    Loaded+=(o,e)=>{if(!closed){detached=false;Refresh();timer.Start();if(dim==null)StartMotion();}};
    PreviewKeyDown+=(o,e)=>{if(e.Key==Key.Escape){if(dim!=null)HideDialog();else if(focused)ToggleFocus();else return;e.Handled=true;}};
    Render();
  }
  public void Close(){
    closed=true;timer.Stop();StopMotion();
    var w=Window.GetWindow(this);if(w!=null)w.Close();
  }
  static DateTime Stamp(){
    try{return File.GetLastWriteTimeUtc(database);}catch{return DateTime.MinValue;}
  }
  async void Refresh(){
    if(closed||detached)return;
    if(reading){rerun=true;return;}
    reading=true;string asked=requestId;
    var stamp=Stamp();
    bool follow=!pinned&&(asked==""||Done)&&!focused&&dim==null&&!writing;
    try{
      string source=origin==Codex||origin==AG?origin:"all";
      var data=await Task.Run(()=>CLI("panel "+(asked==""?"-":asked)+" "+source+(follow?" follow":" pinned")));
      if(asked==requestId&&!closed&&!detached&&(asked==""||Str(Obj(data,"room"),"id")==asked||(!pinned&&dim==null&&!focused))){
        Draw(data);lastRead=stamp;
      }
    }catch(Exception ex){
      if(!closed&&error!=ex.Message){error=ex.Message;mark="";Render();}
    }finally{
      reading=false;
      if(rerun){rerun=false;Refresh();}
    }
  }
  void SelectRoom(string value){
    if(writing)return;
    HideDialog();pinned=true;requestId=value;
    if(value==id)return;
    D cached;
    if(history.TryGetValue(value,out cached)&&rooms.Any(x=>Str(x,"id")==value&&Str(x,"rev")==Str(cached,"rev")&&!Yes(x,"pending")))
      Draw(new D{{"rooms",rooms},{"room",cached}});
    Refresh();
  }
  // Each state-changing action is pinned to the rendered room and revision.
  Action Command(string op,string step="x",string owner="x"){
    string target=id,version=rev;
    return delegate{
      if(closed||writing||target!=id||version!=rev||requestId!=target)return;
      Act(op+" "+target+" "+step+" "+owner+" "+version);
    };
  }
  async void Act(string args){
    writing=true;HideDialog();
    string failure=null;
    try{
      var result=await Task.Run(()=>CLI(args));
      if(!closed&&Str(result,"id")==id&&requestId==id){
        var update=new D{{"rooms",rooms},{"room",result}};
        long saved,after;
        if(long.TryParse(rev,out saved)&&long.TryParse(Str(result,"rev"),out after)&&after>=saved)Draw(update);
      }
    }catch(Exception ex){failure=ex.Message;}
    finally{writing=false;}
    if(closed)return;
    if(failure!=null)Message("操作未完成",failure);
    Refresh();
  }
  void Draw(D data){
    D next=Obj(data,"room");
    var old=id;var prior=rev;
    long shown,incoming;
    if(old==Str(next,"id")&&long.TryParse(prior,out shown)&&long.TryParse(Str(next,"rev"),out incoming)&&incoming<shown)return;
    bool reviewing=modal=="grant"&&NeedsGrant&&old==Str(next,"id");
    bool keepGrant=reviewing&&keep!=null&&keep.IsChecked==true;
    rooms=Rows(data,"rooms");room=next;id=Str(room,"id");requestId=id;rev=Str(room,"rev");error="";
    foreach(var preview in Rows(data,"recent"))history[Str(preview,"id")]=preview;
    foreach(var key in history.Keys.Where(k=>!rooms.Any(x=>Str(x,"id")==k&&Str(x,"rev")==Str(history[k],"rev"))).ToArray())history.Remove(key);
    tasks=Rows(room,"tasks");members=Rows(room,"members");events=Rows(room,"events");
    active=tasks.FirstOrDefault(t=>Yes(t,"active"))??tasks.FirstOrDefault(t=>Yes(t,"current"));
    string updated=id+"|"+rev+"|"+Str(room,"remember")+"|"+Str(room,"observation")+"|"+Str(room,"phase");
    if(old!=id){
      tab=0;expanded=focused=false;list=null;Array.Clear(offsets,0,offsets.Length);viewport.ScrollToTop();HideDialog();
      if(roomPicker!=null){surface.Children.Remove(roomPicker);roomPicker=null;}
    }
    if(updated!=mark){
      if(dim!=null&&modal!="rooms"&&modal!="message"&&(prior!=rev||mark!=""))HideDialog();
      mark=updated;Render();
    }
    UpdateTime();
    if(!writing&&dim==null&&NeedsGrant&&(prompted.Add(id)||reviewing)){
      ShowGrant();
      if(keepGrant&&keep!=null)keep.IsChecked=true;
    }
  }
  void UpdateTime(){
    DateTime start,end;
    if(elapsed!=null&&DateTime.TryParse(Str(events.FirstOrDefault(),"at"),out start)){
      if(!Done||!DateTime.TryParse(Str(tasks.LastOrDefault(),"ended"),out end))end=Done?start:DateTime.UtcNow;
      var span=end.ToUniversalTime()-start.ToUniversalTime();
      if(span<TimeSpan.Zero)span=TimeSpan.Zero;
      elapsed.Text=span.TotalHours>=1?((int)span.TotalHours).ToString()+":"+span.ToString(@"mm\:ss"):span.ToString(@"mm\:ss");
    }
    if(lastBeat!=null)lastBeat.Text="最近心跳  "+Time(Str(Obj(room,"heartbeat"),"at"));
  }
  void FitSheet(){
    double h=focused&&surface.ActualHeight>1?Math.Min(608,Math.Max(215,surface.ActualHeight)):608;
    page.Height=h;if(sheet!=null)sheet.Height=focused?h-68:338;
  }
  void Render(){
    if(list!=null)offsets[tab]=list.VerticalOffset;
    StopMotion();wires.Clear();page.Children.Clear();elapsed=null;list=null;sheet=null;
    var sky=Sky();sky.Height=365;sky.VerticalAlignment=VerticalAlignment.Top;page.Children.Add(sky);
    var layout=new StackPanel();page.Children.Add(layout);
    layout.Children.Add(Header());
    if(error!=""){
      var fail=new StackPanel();fail.Children.Add(Inset(Text(error,15,Red,false,true),16,16,16,16));
      fail.Children.Add(Inset(ActionButton("refresh","重新读取",Refresh),16,0,16,16));
      layout.Children.Add(Inset(Card(fail),16,24,16));return;
    }
    if(!focused)layout.Children.Add(Map());
    if(room==null){
      var none=new StackPanel();
      none.Children.Add(Inset(Text(reading?"正在读取任务":"暂无 Trio 任务",18,Ink,true),20,20,20,8));
      none.Children.Add(Inset(Text("在 Codex 或反重力中使用 /trio 发起任务。",15,Sub,false,true),20,0,20,20));
      layout.Children.Add(Inset(Card(none),14,0,14));return;
    }
    if(!focused)layout.Children.Add(Inset(Progress(),14,0,14));
    sheet=new Grid();FitSheet();
    layout.Children.Add(Inset(Card(sheet),14,focused?3:10,14));
    RenderSheet();UpdateTime();if(IsLoaded&&dim==null)StartMotion();
  }
  internal static Window DesktopWindow(TrioPanel p){
    return new Window{Title="Trio 桌面协作",Width=540,Height=608,MinHeight=320,MinWidth=420,Content=p,
      MaxHeight=SystemParameters.WorkArea.Height,MaxWidth=SystemParameters.WorkArea.Width,WindowStyle=WindowStyle.None,
      Background=Brushes.Transparent,AllowsTransparency=true,ResizeMode=ResizeMode.NoResize,WindowStartupLocation=WindowStartupLocation.CenterScreen};
  }
  [DllImport("user32.dll")]static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [STAThread] static int Main(string[] args){
    try{SetProcessDpiAwarenessContext(new IntPtr(-4));}catch{}
    try{
      var a=new Application();
      if(args.Contains("--antigravity-button")||args.Contains("--check-anchor"))return AntigravityButton.Run(a,args);
      var p=new TrioPanel();
      if(args.Contains("--check")){
        p.Draw(CLI("panel"));
        var content=(FrameworkElement)p.Content;
        foreach(var v in new[]{"panel","时间线","产出与测试"}){
          p.tab=v=="panel"?0:v=="时间线"?1:2;p.Render();
          content.Measure(new Size(540,608));content.Arrange(new Rect(0,0,540,608));content.UpdateLayout();
          var bmp=new RenderTargetBitmap(810,912,144,144,PixelFormats.Pbgra32);bmp.Render(content);
          if(content.ActualWidth!=540||content.ActualHeight!=608)throw new Exception("面板尺寸异常");
          var enc=new PngBitmapEncoder();enc.Frames.Add(BitmapFrame.Create(bmp));using(var f=File.Create(System.IO.Path.Combine(dir,".local",v+".png")))enc.Save(f);
        }
        return 0;
      }
      return a.Run(DesktopWindow(p));
    }catch(Exception ex){File.WriteAllText(System.IO.Path.Combine(dir,".local","panel-error.txt"),ex.ToString());return 1;}
  }
}
