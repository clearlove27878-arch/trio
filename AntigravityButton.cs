using System;
using System.Diagnostics;
using System.Linq;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Threading;
using Forms=System.Windows.Forms;
using Path=System.IO.Path;

// A companion window. No changes to the usage-monitor plugin or Antigravity's page.
internal sealed class AntigravityButton {
  const string CapsuleId="ag-usage-monitor-capsule";
  const string MutexName=@"Local\Trio.AntigravityButton.1";
  const double ButtonWidth=64,ButtonHeight=27;
  [StructLayout(LayoutKind.Sequential)] struct Bounds { public int l,t,r,b; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out Bounds rect);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out int pid);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h,int attr,out int value,int size);
  delegate void WindowEvent(IntPtr hook,uint kind,IntPtr hwnd,int obj,int child,uint thread,uint time);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint first,uint last,IntPtr dll,WindowEvent callback,uint pid,uint tid,uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
  const uint LocationChanged=0x800B,ForegroundChanged=3,SkipOwnProcess=2;
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int height,uint flags);
  [DllImport("user32.dll",EntryPoint="SetWindowLongPtrW")] static extern IntPtr SetStyle(IntPtr h,int i,IntPtr v);
  [DllImport("user32.dll",EntryPoint="GetWindowLongPtrW")] static extern IntPtr GetStyle(IntPtr h,int i);
  static readonly string dir=Path.GetDirectoryName(typeof(AntigravityButton).Assembly.Location);
  static readonly string[] Names={"用量与速度监控","Usage & Speed Monitor","Usage Monitor"};
  static bool IsHost(IntPtr h){
    if(h==IntPtr.Zero||!IsWindowVisible(h)||IsIconic(h))return false;
    try{int pid;GetWindowThreadProcessId(h,out pid);
      using(var p=Process.GetProcessById(pid))return String.Equals(p.ProcessName,"Antigravity",StringComparison.OrdinalIgnoreCase);
    }catch{return false;}
  }
  internal sealed class Anchor {
    public IntPtr Host; public Rect Bar; public double Scale,TitleEdge;
    public AutomationElement Monitor; public Rect MeterPanel;
    public bool Fits {get{return Bar.Left-TitleEdge>=(ButtonWidth+14)*Scale;}}
    public double Left {get{return Bar.Left-(ButtonWidth+7)*Scale;}}
    public double Top {get{return Bar.Top+(Bar.Height-ButtonHeight*Scale)/2;}}
    public Anchor Project(double right,double top,double left,double ratio){
      Rect bar=new Rect(right+Bar.X*ratio,top+Bar.Y*ratio,Bar.Width*ratio,Bar.Height*ratio);
      Rect popup=MeterPanel.IsEmpty?Rect.Empty:new Rect(right+MeterPanel.X*ratio,top+MeterPanel.Y*ratio,MeterPanel.Width*ratio,MeterPanel.Height*ratio);
      return new Anchor{Host=Host,Bar=bar,Scale=Scale*ratio,TitleEdge=left+TitleEdge*ratio,Monitor=Monitor,MeterPanel=popup};
    }
  }
  static AutomationElement Named(AutomationElement root,ControlType kind){
    return root.FindFirst(TreeScope.Descendants,new AndCondition(
      new PropertyCondition(AutomationElement.ControlTypeProperty,kind),
      new OrCondition(Names.Select(x=>(System.Windows.Automation.Condition)new PropertyCondition(AutomationElement.NameProperty,x)).ToArray())));
  }
  // No third-party meter installed. Reserve the window controls and find a
  // free title-bar gap. Never cover a tab, search field or another button.
  internal static Anchor FreeSlot(IntPtr host,Rect window,double scale,Rect[] occupied){
    double edge=window.Left+185*scale;
    double right=window.Right-162*scale;
    var slot=new Rect(right-(ButtonWidth+7)*scale,window.Top+6*scale,ButtonWidth*scale,ButtonHeight*scale);
    foreach(var r in occupied.Where(x=>!x.IsEmpty).OrderByDescending(x=>x.Right)){
      if(slot.IntersectsWith(r))slot.X=r.Left-(ButtonWidth+7)*scale;
    }
    if(slot.Left<edge+7*scale)return null;
    return new Anchor{Host=host,Scale=scale,TitleEdge=edge,MeterPanel=Rect.Empty,
      Bar=new Rect(slot.Right+7*scale,slot.Y,0,slot.Height)};
  }
  static Anchor Independent(IntPtr host,Bounds b,double scale,AutomationElement root){
    var controls=new[]{ControlType.Button,ControlType.TabItem,ControlType.Edit,ControlType.Text,
      ControlType.Hyperlink,ControlType.ComboBox,ControlType.MenuItem};
    var types=controls.Select(x=>(System.Windows.Automation.Condition)new PropertyCondition(AutomationElement.ControlTypeProperty,x));
    var nodes=root.FindAll(TreeScope.Descendants,new AndCondition(new OrCondition(types.ToArray()),
      new PropertyCondition(AutomationElement.IsOffscreenProperty,false)));
    return FreeSlot(host,new Rect(b.l,b.t,b.r-b.l,b.b-b.t),scale,
      nodes.Cast<AutomationElement>().Select(e=>e.Current.BoundingRectangle).ToArray());
  }
  // Only inspect the monitor and the bounding boxes of its title-bar neighbours.
  static Anchor Locate(IntPtr host,bool includePopup=false){
    try{
      Bounds bounds;if(!IsHost(host)||!GetWindowRect(host,out bounds))return null;
      var scale=Math.Max(96u,GetDpiForWindow(host))/96.0;
      var root=AutomationElement.FromHandle(host);
      var capsule=root.FindFirst(TreeScope.Descendants,new PropertyCondition(AutomationElement.AutomationIdProperty,CapsuleId));
      var monitor=Named(capsule??root,ControlType.Button);
      if(monitor==null||monitor.Current.IsOffscreen)return Independent(host,bounds,scale,root);
      var walker=TreeWalker.ControlViewWalker;
      if(capsule==null)capsule=walker.GetParent(monitor);
      if(capsule==null)return null;
      var box=capsule.Current.BoundingRectangle;
      var meter=monitor.Current.BoundingRectangle;
      if(box.IsEmpty||box.Width<32*scale||box.Height>58*scale||box.Height<12*scale||!box.IntersectsWith(meter)
          ||box.Top<bounds.t-1||box.Bottom>bounds.t+78*scale||box.Right>bounds.r+2||box.Left<bounds.l+100*scale)return null;
      var prev=walker.GetPreviousSibling(capsule);
      double edge=bounds.l+185*scale;
      if(prev!=null){
        var title=prev.Current.BoundingRectangle;
        if(!title.IsEmpty&&title.IntersectsWith(new Rect(bounds.l,box.Top,bounds.r-bounds.l,box.Height))){
          var nodes=prev.FindAll(TreeScope.Descendants,new OrCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Button),
            new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Hyperlink)));
          if(nodes.Count==0)edge=Math.Max(edge,title.Right);
          foreach(AutomationElement e in nodes){
            var b=e.Current.BoundingRectangle;
            if(!b.IsEmpty&&b.Bottom>box.Top&&b.Top<box.Bottom)edge=Math.Max(edge,b.Right);
          }
        }
      }
      var meterPanel=Rect.Empty;
      if(includePopup)try{
        var popup=Named(root,ControlType.Window);
        if(popup!=null&&!popup.Current.IsOffscreen)meterPanel=popup.Current.BoundingRectangle;
      }catch(ElementNotAvailableException){}
      return new Anchor{Host=host,Bar=box,Scale=scale,TitleEdge=edge,Monitor=monitor,MeterPanel=meterPanel};
    }catch{return null;}
  }
  static Window Shell(string name,double width,double height){
    var win=new Window{Title=name,Width=width,Height=height,WindowStyle=WindowStyle.None,ResizeMode=ResizeMode.NoResize,
      Background=Brushes.Transparent,AllowsTransparency=true,ShowInTaskbar=false,ShowActivated=false,Topmost=false,
      Left=-12000,Top=-12000,UseLayoutRounding=true,FontFamily=new FontFamily("Segoe UI, Microsoft YaHei UI")};
    var h=new WindowInteropHelper(win).EnsureHandle();
    SetStyle(h,-20,new IntPtr(GetStyle(h,-20).ToInt64()|0x08000080));
    return win;
  }
  static Brush ColorBrush(string value){return (Brush)new BrushConverter().ConvertFromString(value);}
  internal static Button Chip(bool dark){
    var row=new StackPanel{Orientation=Orientation.Horizontal,VerticalAlignment=VerticalAlignment.Center,HorizontalAlignment=HorizontalAlignment.Center};
    var color=ColorBrush(dark?"#C9BEFA":"#6552AE");
    row.Children.Add(new System.Windows.Shapes.Path{Data=Geometry.Parse("M 2,12 L 8,2 L 14,12 Z M 2,12 L 8,8 L 14,12 M 8,8 L 8,2"),
      Width=15,Height=15,Stretch=Stretch.Uniform,Stroke=color,StrokeThickness=1.45,StrokeLineJoin=PenLineJoin.Round,Margin=new Thickness(0,0,5,0)});
    row.Children.Add(new TextBlock{Text="Trio",FontSize=14,FontWeight=FontWeights.SemiBold,Foreground=color,VerticalAlignment=VerticalAlignment.Center});
    var normal=ColorBrush(dark?"#353247":"#F0EDFB");var hover=ColorBrush(dark?"#47415E":"#E6E0FA");
    var plate=new Border{Background=normal,Child=row,CornerRadius=new CornerRadius(9),Width=ButtonWidth,Height=ButtonHeight};
    var b=new Button{Focusable=false,Content=plate,Cursor=System.Windows.Input.Cursors.Hand,ToolTip="打开或收起 Trio",
      Template=new ControlTemplate(typeof(Button)){VisualTree=new FrameworkElementFactory(typeof(ContentPresenter))}};
    AutomationProperties.SetName(b,"Trio 协作面板");AutomationProperties.SetAutomationId(b,"trio-launcher");
    b.MouseEnter+=(o,e)=>plate.Background=hover;b.MouseLeave+=(o,e)=>plate.Background=normal;
    b.PreviewMouseLeftButtonDown+=(o,e)=>plate.Opacity=.78;b.PreviewMouseLeftButtonUp+=(o,e)=>plate.Opacity=1;
    b.LostMouseCapture+=(o,e)=>plate.Opacity=1;
    return b;
  }
  static void Place(Window w,IntPtr owner,double x,double y){
    var interop=new WindowInteropHelper(w);
    if(interop.Owner!=owner)interop.Owner=owner;
    int left=(int)Math.Round(x),top=(int)Math.Round(y);
    Bounds r;
    if(!GetWindowRect(interop.Handle,out r)||r.l!=left||r.t!=top)
      SetWindowPos(interop.Handle,IntPtr.Zero,left,top,0,0,0x0015|0x0200);
    if(!w.IsVisible)w.Show();
  }
  readonly Window chip=Shell("Trio · Antigravity",ButtonWidth,ButtonHeight);
  readonly Window panel=Shell("Trio · 协作面板",588,656);
  readonly IntPtr chipHandle,panelHandle;
  readonly DispatcherTimer timer=new DispatcherTimer{Interval=TimeSpan.FromMilliseconds(250)};
  Anchor anchor,measured; bool busy; int ticks; DateTime lastProbe,lastSeen=DateTime.UtcNow,lastMotion;
  Bounds measuredBounds,placedBounds;
  readonly WindowEvent windowEvent;
  IntPtr tracked,positionHook,focusHook;int trackedPid;
  bool layoutQueued,focusQueued,exiting;
  AntigravityButton(){
    chipHandle=new WindowInteropHelper(chip).Handle;
    panelHandle=new WindowInteropHelper(panel).Handle;
    bool dark=Convert.ToInt32(Microsoft.Win32.Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize","AppsUseLightTheme",1))==0;
    var button=Chip(dark);button.Click+=(o,e)=>{if(panel.IsVisible)ClosePanel();else ShowPanel();};
    chip.Content=button;
    windowEvent=OnWindowEvent;
    focusHook=SetWinEventHook(ForegroundChanged,ForegroundChanged,IntPtr.Zero,windowEvent,0,0,SkipOwnProcess);
    Application.Current.Exit+=(o,e)=>ReleaseHooks();
    timer.Tick+=(o,e)=>Tick();timer.Start();
    chip.Dispatcher.BeginInvoke(DispatcherPriority.Loaded,new Action(SyncTarget));
  }
  void ReleaseHooks(){
    exiting=true;timer.Stop();
    if(positionHook!=IntPtr.Zero)UnhookWinEvent(positionHook);
    if(focusHook!=IntPtr.Zero)UnhookWinEvent(focusHook);
    positionHook=focusHook=IntPtr.Zero;
  }
  void OnWindowEvent(IntPtr hook,uint kind,IntPtr hwnd,int obj,int child,uint thread,uint time){
    if(exiting||chip.Dispatcher.HasShutdownStarted)return;
    if(kind==ForegroundChanged){
      if(focusQueued)return;
      focusQueued=true;chip.Dispatcher.BeginInvoke(DispatcherPriority.Input,new Action(delegate{
        focusQueued=false;if(!exiting)SyncTarget();
      }));
    }else if(kind==LocationChanged&&hwnd==tracked&&obj==0&&child==0&&!layoutQueued){
      layoutQueued=true;chip.Dispatcher.BeginInvoke(DispatcherPriority.Render,new Action(delegate{
        layoutQueued=false;if(!exiting)FollowBounds();
      }));
    }
  }
  void Track(IntPtr next){
    if(positionHook!=IntPtr.Zero)UnhookWinEvent(positionHook);
    positionHook=IntPtr.Zero;tracked=next;trackedPid=0;
    Hide();measured=null;lastProbe=lastMotion=DateTime.MinValue;
    if(next==IntPtr.Zero)return;
    GetWindowThreadProcessId(next,out trackedPid);
    if(trackedPid!=0)positionHook=SetWinEventHook(LocationChanged,LocationChanged,IntPtr.Zero,windowEvent,(uint)trackedPid,0,SkipOwnProcess);
  }
  static bool Same(Bounds a,Bounds b){return a.l==b.l&&a.t==b.t&&a.r==b.r&&a.b==b.b;}
  bool ValidBounds(out Bounds rect){
    int pid,cloaked;
    rect=new Bounds();
    return tracked!=IntPtr.Zero&&GetWindowThreadProcessId(tracked,out pid)!=0&&pid==trackedPid&&
      IsWindowVisible(tracked)&&!IsIconic(tracked)&&GetWindowRect(tracked,out rect)&&
      (DwmGetWindowAttribute(tracked,14,out cloaked,4)!=0||cloaked==0);
  }
  // Position is derived from the last stable measurement, never from the last
  // projected frame. UI Automation is kept off this path, including during resize.
  void FollowBounds(){
    Bounds rect;
    if(!ValidBounds(out rect)){Hide();return;}
    if(measured==null)return;
    if(!Same(placedBounds,rect)){
      lastMotion=DateTime.UtcNow;
      if(rect.r-rect.l!=placedBounds.r-placedBounds.l||rect.b-rect.t!=placedBounds.b-placedBounds.t)
        lastProbe=DateTime.MinValue;
    }
    placedBounds=rect;
    double ratio=Math.Max(96u,GetDpiForWindow(tracked))/96.0/measured.Scale;
    anchor=measured.Project(rect.r-measuredBounds.r*ratio,rect.t-measuredBounds.t*ratio,rect.l-measuredBounds.l*ratio,ratio);
    if(!anchor.Fits){if(chip.IsVisible)chip.Hide();}
    else Place(chip,tracked,anchor.Left,anchor.Top);
    if(panel.IsVisible)PlacePanel();
  }
  void ClosePanel(){
    panel.Hide();panel.Content=null;
  }
  void Hide(){
    if(panel.IsVisible)ClosePanel();
    if(chip.IsVisible)chip.Hide();
    anchor=null;
  }
  IntPtr FrontHost(){
    var fg=GetForegroundWindow();
    var a=anchor;
    return (fg==chipHandle||fg==panelHandle)&&a!=null?a.Host:fg;
  }
  readonly WeakReference previousBoard=new WeakReference(null);
  // The third-party monitor owns its own opening, closing and focus policy.
  void ShowPanel(){
    if(anchor==null)return;
    var board=previousBoard.Target as Grid;
    if(board==null){
      var view=new TrioPanel("antigravity",null,ClosePanel);
      board=new Grid{Margin=new Thickness(24)};
      board.Children.Add(new Border{CornerRadius=new CornerRadius(14),Background=Brushes.White,IsHitTestVisible=false,
        Effect=new DropShadowEffect{BlurRadius=22,ShadowDepth=5,Direction=270,Opacity=.22,RenderingBias=RenderingBias.Performance}});
      board.Children.Add(view);
      previousBoard.Target=board;
    }
    panel.Content=board;lastProbe=DateTime.MinValue;PlacePanel();
  }
  Window desktop;
  void OpenDesktop(){
    if(desktop==null){
      desktop=TrioPanel.DesktopWindow(new TrioPanel("antigravity",null,null));
      desktop.Closed+=(o,e)=>desktop=null;
      desktop.Show();
    }
    if(desktop.WindowState==WindowState.Minimized)desktop.WindowState=WindowState.Normal;
    desktop.Activate();
  }
  // Empty, short-lived signals only. The room, approval and original native
  // session are validated in one transaction by Node before a read can start.
  static readonly string local=Path.Combine(dir,".local");
  static readonly string node=TrioPanel.NodePath();
  static readonly System.Text.RegularExpressions.Regex signal=new System.Text.RegularExpressions.Regex(
    @"\A(?:open-|read-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.wake\z");
  void CheckSignals(){
    try{
      foreach(string file in Directory.EnumerateFiles(local,"*.wake")){
        var match=signal.Match(Path.GetFileName(file));
        if(!match.Success)continue;
        var info=new FileInfo(file);
        if(!info.Exists||info.Length!=0||(info.Attributes&FileAttributes.ReparsePoint)!=0)continue;
        if((DateTime.UtcNow-info.LastWriteTimeUtc).TotalSeconds>5){File.Delete(file);continue;}
        if(!match.Groups[1].Success)OpenDesktop();
        else{
          var start=new ProcessStartInfo(node,"--no-warnings trio.mjs desktop-read "+match.Groups[1].Value+" "+match.Groups[2].Value){
            WorkingDirectory=dir,UseShellExecute=false,CreateNoWindow=true,WindowStyle=ProcessWindowStyle.Hidden};
          using(var worker=Process.Start(start)){if(worker==null)continue;}
        }
        File.Delete(file);
      }
    }catch(IOException){}catch(UnauthorizedAccessException){}catch(System.ComponentModel.Win32Exception){}
  }
  void PlacePanel(){
    var a=anchor;var area=Forms.Screen.FromHandle(a.Host).WorkingArea;double s=a.Scale;
    double top=a.Bar.Bottom+4*s;
    double height=Math.Min(608,Math.Max(240,(area.Bottom-top)/s-10));
    panel.Height=height+48;
    double edge=a.MeterPanel.IsEmpty?a.Left+ButtonWidth*s:a.MeterPanel.Left-12*s;
    double left=Math.Max(area.Left,Math.Min(edge,area.Right)-540*s);
    Place(panel,a.Host,left-24*s,Math.Min(top,area.Bottom-height*s)-24*s);
  }
  [DllImport("user32.dll")]static extern short GetAsyncKeyState(int key);
  IntPtr lastForeground;int misses;
  void Tick(){
    if(ticks%2==0)CheckSignals();
    if(++ticks%20==0){
      bool alive=false;
      foreach(var p in Process.GetProcessesByName("Antigravity"))using(p){try{if(p.MainWindowHandle!=IntPtr.Zero){
        alive=true;if(tracked==IntPtr.Zero&&IsHost(p.MainWindowHandle))Track(p.MainWindowHandle);
      }}catch{}}
      if(alive||desktop!=null)lastSeen=DateTime.UtcNow;
      else if((DateTime.UtcNow-lastSeen).TotalSeconds>35){timer.Stop();Application.Current.Shutdown();return;}
    }
    SyncTarget();
  }
  async void SyncTarget(){
    if(exiting)return;
    var fg=FrontHost();
    int pid;
    if(tracked!=IntPtr.Zero&&(GetWindowThreadProcessId(tracked,out pid)==0||pid!=trackedPid))Track(IntPtr.Zero);
    if(fg!=lastForeground||tracked==IntPtr.Zero){
      lastForeground=fg;
      if(fg!=tracked&&IsHost(fg))Track(fg);
    }
    Bounds rect;
    if(!ValidBounds(out rect)){Hide();return;}
    var target=tracked;
    lastSeen=DateTime.UtcNow;
    if(anchor==null||!Same(placedBounds,rect))FollowBounds();
    if(panel.IsVisible&&fg!=target)ClosePanel();
    if(panel.IsVisible&&(GetAsyncKeyState(27)&32768)!=0)ClosePanel();
    if(busy)return;
    if(panel.IsVisible&&anchor!=null&&(GetAsyncKeyState(1)&32768)!=0){
      var p=Forms.Cursor.Position;
      if(anchor.Bar.Contains(p.X,p.Y))lastProbe=DateTime.MinValue;
    }
    if(measured!=null&&(DateTime.UtcNow-lastMotion).TotalMilliseconds<125)return;
    if((DateTime.UtcNow-lastProbe).TotalMilliseconds<(measured==null?550:panel.IsVisible?800:fg==target?1750:6000))return;
    lastProbe=DateTime.UtcNow;busy=true;
    Anchor next=null;bool popup=panel.IsVisible;
    try{next=await Task.Run(()=>Locate(target,popup));}finally{busy=false;}
    if(exiting||target!=tracked)return;
    Bounds latest;
    if(!ValidBounds(out latest)){Hide();return;}
    if(!Same(rect,latest)){
      lastProbe=DateTime.MinValue;FollowBounds();return;
    }
    if(next==null){
      if(measured!=null&&++misses<3)return;
      if(panel.IsVisible&&anchor!=null){chip.Hide();return;}
      measured=null;Hide();return;
    }
    misses=0;measured=next;measuredBounds=placedBounds=rect;
    FollowBounds();
  }
  static int Check(){
    var lines=new System.Collections.Generic.List<string>();
    foreach(var p in Process.GetProcessesByName("Antigravity"))using(p){
      var h=p.MainWindowHandle;if(h==IntPtr.Zero)continue;
      var info=Task.Run(()=>Locate(h)).GetAwaiter().GetResult();
      if(info==null){lines.Add("monitor not visible");continue;}
      if(info.Monitor==null){lines.Add("independent Trio button");continue;}
      lines.Add(String.Format("monitor={0}, titleRight={1}, dpi={2}, space={3}, x={4}, y={5}, invoke={6}",info.Bar,info.TitleEdge,info.Scale*96,info.Fits,info.Left,info.Top,
        info.Monitor.GetCurrentPropertyValue(AutomationElement.IsInvokePatternAvailableProperty)));
      lines.Add(String.Join(",",info.Monitor.GetSupportedPatterns().Select(x=>x.ProgrammaticName)));
    }
    File.WriteAllLines(Path.Combine(dir,".local","anchor-check.txt"),lines);
    return lines.Count==0?2:0;
  }
  internal static int Run(Application app,string[] args){
    if(args.Contains("--check-anchor"))return Check();
    bool first;
    using(var mutex=new Mutex(true,MutexName,out first)){
      if(!first)return 0;
      app.ShutdownMode=ShutdownMode.OnExplicitShutdown;
      var watcher=new AntigravityButton();int code=app.Run();GC.KeepAlive(watcher);return code;
    }
  }
}
