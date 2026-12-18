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
  const string Ink="#172544",Sub="#50627E",Blue="#375DC6",Green="#177B59",Amber="#965E10",Red="#B04039",Line="#E3EAF5";
  const string Codex="codex",AG="antigravity",DS="deepseek";
  static readonly Dictionary<string,Brush> palette=new Dictionary<string,Brush>();
  static readonly Dictionary<string,BitmapSource> logos=new Dictionary<string,BitmapSource>();
  static readonly Dictionary<string,string> icons=new Dictionary<string,string>{
    {"expand","M3 9 V3 H9 M15 3 H21 V9 M21 15 V21 H15 M9 21 H3 V15"},
    {"restore","M9 3 V9 H3 M21 9 H15 V3 M15 21 V15 H21 M3 15 H9 V21"},
    {"trio","M2 22 L13 3 24 22 Z M2 22 L13 15 24 22 M13 15 L13 3"},
    {"down","M6 9 L12 15 18 9"},{"right","M9 6 L15 12 9 18"},{"up","M6 15 L12 9 18 15"},
    {"close","M6 6 L18 18 M6 18 L18 6"},{"back","M9 5 L2 12 9 19 M2 12 H22"},
    {"ok","M4 12 L9 17 20 6"},{"pause","M8 6 V18 M16 6 V18"},
    {"wave","M4 10 V14 M9 4 V20 M14 7 V17 M19 10 V14"},
    {"clock","M21 12 A9 9 0 1 1 3 12 A9 9 0 1 1 21 12 M12 6.5 V12 L16 14"},
    {"log","M3.5 10 A8.8 8.8 0 1 1 4.7 17 M3.5 4 V10 H9 M12 7.5 V12 L15.5 14"},
    {"team","M3 20 V19 C3 12 16 12 16 19 V20 M13 7.5 A3.5 3.5 0 1 1 6 7.5 A3.5 3.5 0 1 1 13 7.5 M16 4.4 A3.5 3.5 0 0 1 16 10.8 M18 14.4 Q21 15 21 20"},
    {"folder","M2 6 Q2 4 4 4 H9 L12 7 H20 Q22 7 22 9 V18 Q22 20 20 20 H4 Q2 20 2 18 Z M2 10 H22"},
    {"shield","M12 2 Q8 4.5 4 5.3 V11 C4 15 6 19 12 22 C18 19 20 15 20 11 V5.3 Q16 4.5 12 2 Z M8.6 12 L11 14.3 16 9"},
    {"doc","M5 3 H14 L19 8 V21 H5 Z M14 3 V8 H19 M9 12 H15 M9 16 H15"},
    {"search","M17 10 A7 7 0 1 1 3 10 A7 7 0 1 1 17 10 M15 15 L21 21"},
    {"pen","M13 6 L18 11 M4 15 L16 3 Q17.5 1.5 19 3 L21 5 Q22.5 6.5 21 8 L9 20 3 21 Z M14 21 H22"},
    {"code","M8 6 L2 12 8 18 M16 6 L22 12 16 18 M14 3 L10 21"},
    {"warn","M12 3 L22 21 H2 Z M12 9 V14 M12 17 V17.5"},
    {"person","M16 7.5 A4 4 0 1 1 8 7.5 A4 4 0 1 1 16 7.5 M4 20 C4 12 20 12 20 20"},
    {"swap","M3 7 H20 L16 3 M21 17 H4 L8 21"},{"dots","M4 12 H4.1 M12 12 H12.1 M20 12 H20.1"}
  };
  static Brush Paint(string color){
    Brush b;
    if(!palette.TryGetValue(color,out b)){
      b=(Brush)new BrushConverter().ConvertFromString(color);b.Freeze();palette[color]=b;
    }
    return b;
  }
  static Color Hue(string color){return ((SolidColorBrush)Paint(color)).Color;}
  static LinearGradientBrush Fade(string a,string b,double degrees=90){
    var brush=new LinearGradientBrush(Hue(a),Hue(b),degrees);brush.Freeze();return brush;
  }
  static TextBlock Text(string s,double size=14,string color=Ink,bool strong=false,bool wrap=false){
    var t=new TextBlock{Text=s??"",FontSize=size,Foreground=Paint(color),
      FontWeight=strong?FontWeights.SemiBold:FontWeights.Normal,VerticalAlignment=VerticalAlignment.Center,
      TextWrapping=wrap?TextWrapping.Wrap:TextWrapping.NoWrap,TextTrimming=wrap?TextTrimming.None:TextTrimming.CharacterEllipsis};
    if(!wrap&&s!=null&&s.Length>14)t.ToolTip=s;
    return t;
  }
  static T Inset<T>(T e,double left=0,double top=0,double right=0,double bottom=0)where T:FrameworkElement{
    e.Margin=new Thickness(left,top,right,bottom);return e;
  }
  static Border Box(UIElement child,string bg="Transparent",double radius=0,double x=0,double y=0){
    return new Border{Child=child,CornerRadius=new CornerRadius(radius),Background=Paint(bg),Padding=new Thickness(x,y,x,y)};
  }
  static StackPanel Row(params UIElement[] items){
    var p=new StackPanel{Orientation=Orientation.Horizontal,VerticalAlignment=VerticalAlignment.Center};
    foreach(var item in items)if(item!=null)p.Children.Add(item);
    return p;
  }
  static Grid Cols(params FrameworkElement[] cells){
    var p=new Grid();
    foreach(var cell in cells){
      if(cell==null)continue;
      Grid.SetColumn(cell,p.ColumnDefinitions.Count);
      p.ColumnDefinitions.Add(new ColumnDefinition{Width=cell.Tag as string=="fill"?new GridLength(1,GridUnitType.Star):GridLength.Auto});
      p.Children.Add(cell);
    }
    return p;
  }
  static T Flex<T>(T e)where T:FrameworkElement{e.Tag="fill";return e;}
  static readonly Dictionary<string,Geometry> paths=new Dictionary<string,Geometry>();
  static FrameworkElement Icon(string name,double size=18,string color=Sub,double weight=1.9){
    var g=new Canvas{Width=24,Height=24};
    Geometry shape;if(!paths.TryGetValue(name,out shape)){shape=Geometry.Parse(icons[name]);shape.Freeze();paths[name]=shape;}
    var path=new Stroke{Data=shape,Stroke=Paint(color),StrokeThickness=weight,
      StrokeLineJoin=PenLineJoin.Round,StrokeStartLineCap=PenLineCap.Round,StrokeEndLineCap=PenLineCap.Round};
    g.Children.Add(path);
    return new Viewbox{Width=size,Height=size,Child=g,VerticalAlignment=VerticalAlignment.Center};
  }
  static string RoleIcon(string name){
    string s=name.ToLowerInvariant();
    if(s.Contains("writ")||s.Contains("写")||s.Contains("文稿"))return "pen";
    if(s.Contains("scan")||s.Contains("review")||s.Contains("审")||s.Contains("核"))return "search";
    if(s.Contains("code")||s.Contains("work")||s.Contains("代码"))return "code";
    return "person";
  }
  static FrameworkElement Logo(string who,double size=23){
    if(who!=AG&&who!=Codex&&who!=DS)return Icon(RoleIcon(who),size,RoleIcon(who)=="pen"?"#8863C8":Blue);
    BitmapSource b;
    if(!logos.TryGetValue(who,out b)){
      var img=new BitmapImage();
      using(var stream=typeof(TrioPanel).Assembly.GetManifestResourceStream(who+".png")){
        img.BeginInit();img.StreamSource=stream;img.CacheOption=BitmapCacheOption.OnLoad;img.EndInit();
      }
      img.Freeze();logos[who]=img;b=img;
    }
    var result=new Image{Source=b,Width=size,Height=size,VerticalAlignment=VerticalAlignment.Center};
    RenderOptions.SetBitmapScalingMode(result,BitmapScalingMode.HighQuality);return result;
  }
  static readonly ControlTemplate cleanButton=new ControlTemplate(typeof(Button)){VisualTree=new FrameworkElementFactory(typeof(ContentPresenter))};
  static Button Click(string key,string label,UIElement child,Action action,double radius=8,string bg="Transparent",string hover="#122955CA"){
    var plate=Box(child,bg,radius);var shift=new TranslateTransform();plate.RenderTransform=shift;
    var button=new Button{Content=plate,Template=cleanButton,HorizontalAlignment=HorizontalAlignment.Stretch,
      HorizontalContentAlignment=HorizontalAlignment.Stretch,VerticalContentAlignment=VerticalAlignment.Stretch,
      Cursor=Cursors.Hand,ToolTip=label};
    AutomationProperties.SetAutomationId(button,key);AutomationProperties.SetName(button,label);
    ToolTipService.SetInitialShowDelay(button,700);
    button.MouseEnter+=(o,e)=>plate.Background=Paint(hover);
    button.MouseLeave+=(o,e)=>plate.Background=Paint(bg);
    button.PreviewMouseLeftButtonDown+=(o,e)=>{shift.Y=1;plate.Opacity=.79;};
    button.LostMouseCapture+=(o,e)=>{shift.Y=0;plate.Opacity=1;};
    button.PreviewMouseLeftButtonUp+=(o,e)=>{shift.Y=0;plate.Opacity=1;};
    button.Click+=(o,e)=>action();
    return button;
  }
  static Button ActionButton(string key,string title,Action action,string kind=""){
    var primary=kind=="primary";var danger=kind=="danger";
    var text=Text(title,14.5,primary?"#FFFFFF":danger?Red:"#304467",true);
    text.HorizontalAlignment=HorizontalAlignment.Center;
    var button=Click(key,title,Box(text,"Transparent",0,10,0),action,10,
      primary?"#3D61CA":danger?"#FFF0EE":"#EEF3FB",primary?"#2C4FB8":danger?"#FFE1DE":"#DFE9FD");
    button.Height=39;return button;
  }
  static DropShadowEffect Shadow(double blur,double depth,double opacity){
    return new DropShadowEffect{BlurRadius=blur,ShadowDepth=depth,Direction=270,Color=Hue("#243E70"),Opacity=opacity,RenderingBias=RenderingBias.Performance};
  }
  static Grid Card(UIElement child,double radius=16){
    var layers=new Grid();var shadow=Box(null,"#FFFFFF",radius);shadow.IsHitTestVisible=false;shadow.Effect=Shadow(11,3,.12);
    layers.Children.Add(shadow);layers.Children.Add(Box(child,"#FFFFFF",radius));return layers;
  }
  static readonly Geometry hex=Geometry.Parse("M40.5 4.1 Q50 -1.35 59.5 4.1 L89.95 21.68 Q99.45 27.16 99.45 38.13 V73.3 Q99.45 84.27 89.95 89.76 L59.5 107.34 Q50 112.83 40.5 107.34 L10.05 89.76 Q.55 84.27 .55 73.3 V38.13 Q.55 27.16 10.05 21.68 Z");
  static void Put(Canvas canvas,FrameworkElement item,double x,double y){
    Canvas.SetLeft(item,x);Canvas.SetTop(item,y);canvas.Children.Add(item);
  }
  static DrawingBrush texture;
  static DrawingBrush Honeycomb(){
    if(texture!=null)return texture;
    var pattern=new DrawingGroup();
    using(var dc=pattern.Open()){
      var pen=new Pen(Paint("#1E7290C9"),1.1);
      for(int r=-1;r<=5;r++)for(int col=-1;col<8;col++){
        var tr=new MatrixTransform(.78,0,0,.78,col*80+(r%2==0?-9:31),10.6+r*69.28);
        dc.PushTransform(tr);dc.DrawGeometry(null,pen,hex);dc.Pop();
      }
    }
    pattern.Freeze();
    texture=new DrawingBrush(pattern){ViewboxUnits=BrushMappingMode.Absolute,Viewbox=new Rect(0,0,540,365),Stretch=Stretch.Fill};
    texture.Freeze();return texture;
  }
  static FrameworkElement Sky(){
    var g=new Grid{IsHitTestVisible=false,ClipToBounds=true};
    g.Background=Fade("#F8FBFF","#D5E4FF",17);
    var mesh=new Border{Background=Honeycomb()};
    var mask=new LinearGradientBrush(Hue("#00FFFFFF"),Colors.White,90);
    mask.GradientStops.Add(new GradientStop(Colors.White,.29));mesh.OpacityMask=mask;g.Children.Add(mesh);
    var wash=new LinearGradientBrush(Hue("#00F5F8FE"),Hue("#F4F7FC"),90);
    wash.GradientStops.Add(new GradientStop(Hue("#00F5F8FE"),.45));
    g.Children.Add(new Border{Background=wash});return g;
  }
  static FrameworkElement Hexagon(double width,bool live=false){
    var canvas=new Canvas{Width=100,Height=112,UseLayoutRounding=false};
    Put(canvas,new Stroke{Data=hex,Fill=Paint("#CBD8F0"),Stroke=Paint("#ADBFDA"),StrokeThickness=1,Effect=Shadow(18,7,.23)},0,2.6);
    Put(canvas,new Stroke{Data=hex,Fill=Paint("#E5EDFF"),Stroke=Paint("#C0CEE6"),StrokeThickness=1},0,1.4);
    var white=new LinearGradientBrush(Colors.White,Hue("#EFF4FF"),90);
    white.GradientStops.Add(new GradientStop(Colors.White,.91));
    Put(canvas,new Stroke{Data=hex,Fill=white,Stroke=live?Fade("#88AFFF","#4168DA"):Fade("#D1DAEB","#B4C4DF"),StrokeThickness=live?2.9:1.12},0,0);
    return new Viewbox{Width=width,Height=width*1.12,Child=canvas,Stretch=Stretch.Fill};
  }
  static string Tone(string state){
    switch(state){
      case "done":return Green;case "wait":return Amber;case "failed":return Red;case "work":return Blue;default:return Sub;
    }
  }
  static string Tint(string state){
    switch(state){
      case "done":return "#E8F7F0";case "wait":return "#FFF4DF";case "failed":return "#FFF0EE";case "work":return "#EDF3FF";default:return "#EFF2F7";
    }
  }
  static string StatusIcon(string tone){return tone=="done"?"ok":tone=="failed"?"warn":tone=="work"?"wave":tone=="wait"?"clock":"pause";}
  static Border Pill(string label,string state){
    var c=Tone(state);var p=Box(Row(new Dot{Height=6,Width=6,Fill=Paint(c)},Inset(Text(label,13.5,c,true),6)),Tint(state),7,8,2);
    p.VerticalAlignment=VerticalAlignment.Center;return p;
  }
}
